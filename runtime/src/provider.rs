//! C05 — what a provider run is actually allowed to be *claimed* to be.
//!
//! This module runs no provider. It makes no network call, holds no credential,
//! starts no process and performs no AI call: the only way out is the
//! [`ProviderPort`] seam, whose sole implementation in this crate is the
//! synthetic test double below. What is implemented here is the judgement —
//! which is where C05 says the mistakes live:
//!
//! > 모델 목록이나 시작 성공은 응답 성공이 아니다.
//!
//! So the rules this file exists to enforce, stated as refusals rather than
//! hopes. **None** of the following is evidence of anything:
//!
//! * a session was created;
//! * a process exited 0;
//! * the provider accepted the connection, or listed a model;
//! * a human-readable line on a screen says "Logged in as …".
//!
//! Authorisation comes from a typed, scoped grant checked through
//! [`PolicyPort`] — never from parsing prose (C07/C08). Completion comes from
//! one validated terminal bearing the acknowledged receipt and *this* attempt's
//! id. Anything else is [`Outcome::Unknown`], which is handed to C09 rather than
//! resolved here, and is never repaired by sending the request again.
//!
//! ## Why the policy port is a mock and not `policy.rs`
//!
//! The staged `policy.rs` had an open authority blocker when this module was
//! written (M2.md B1: enforcement evidence accepted without being bound to the
//! engine's platform). M4.md records that as **fixed and accepted**, so that
//! particular reason is spent. The port stays, for a standing one: an
//! authorisation decision this module merely *asks for* cannot be widened by
//! this module, and keeping the seam decoupled is what makes that checkable.
//! The only implementation here remains synthetic.
//!
//! ## One stated rule about refusals
//!
//! A `ProviderRejected` anywhere in a run decides it, including after an
//! otherwise valid terminal. That is deliberate and fail-closed — a provider
//! that refuses has not answered — but unlike `FrameAfterTerminal` it is not
//! reported as a frame-ordering fault, so it is written down here rather than
//! left to be inferred from the code.

#![allow(dead_code)]

use serde_json::{json, Value};
use std::fmt;

// ===========================================================================
// Identity — one attempt, one provider, one request
// ===========================================================================

/// The attempt this run belongs to. Acknowledged explicitly on every terminal:
/// a result that does not name the current attempt settles nothing about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttemptId {
    pub task: String,
    pub attempt: String,
}

/// Which provider was approved. Changing provider is a new approval, never a
/// fallback for a refused one (C08-X).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderId(pub String);

/// The id the provider issued for a request it acknowledged receiving. Every
/// later frame must carry it; a frame that does not belongs to another request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReceiptId(pub String);

/// One request, as this module will let it be sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub provider: ProviderId,
    pub attempt: AttemptId,
    /// The limited request context, already reduced by the caller. Never widened
    /// here and never logged by this module.
    pub prompt: String,
    /// Whether the approved scope includes a paid call. A request that needs
    /// one without a grant for one is not sent (C05-X, C08).
    pub needs_paid_call: bool,
}

/// What the provider reported it consumed.
///
/// `NotReported` is the whole point: a provider that sent no usage has usage
/// that is **unconfirmed**. It is never rendered as `0`, and it is never a
/// reason to pick a different provider (C05-B).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Usage {
    Reported { input_units: u64, output_units: u64 },
    NotReported,
}

// ===========================================================================
// C07 / C08 — the authorisation boundary
// ===========================================================================

/// An explicit, scoped permission. Every field is part of the scope, so a grant
/// cannot drift onto another attempt, another provider or a wider action by
/// being *nearly* right (C08: 다른 작업·세션으로 포괄 승격하지 않는다).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopedGrant {
    pub provider: ProviderId,
    pub attempt: AttemptId,
    /// The approval plan this grant was issued against. A grant is valid only
    /// while that plan is the current one (C08: 범위와 판이 유효한 동안만).
    pub plan: u64,
    /// Whether this grant covers a paid call, separately from existing at all.
    pub covers_paid_call: bool,
    /// Whether it covers sending anything outside the machine.
    pub covers_external_send: bool,
}

/// Why a send was or was not permitted. Each negative answer is distinct
/// because they call for different handling: a revoked grant is a decision, a
/// stale one needs re-approval, an absent one was never given, and a grant for
/// another session is someone else's. All four send nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Permit {
    Granted(ScopedGrant),
    /// No grant exists for this request at all.
    Absent,
    /// A grant exists but was issued against an older plan (C08-B).
    Stale {
        granted_plan: u64,
        current_plan: u64,
    },
    /// A grant existed and was withdrawn before use (C08-R).
    Revoked,
    /// A grant exists, for a different attempt or provider.
    WrongSession,
    /// A grant exists for this request but does not cover what the request
    /// requires — a paid call under a grant that covers none, say. Distinct
    /// from `Absent`: permission was given, just not for this.
    OutOfScope,
}

/// The authorisation seam. Deliberately a port: this module asks, it does not
/// decide, and it cannot be handed a "yes" that it then widens.
///
/// `pub(crate)` on purpose — this is not a published policy API, and the staged
/// `policy.rs` is explicitly *not* behind it (see the module docs).
pub(crate) trait PolicyPort {
    /// Re-checked immediately before the send, never read from a cache: C08
    /// requires the same scope to be confirmed just before it is acted on.
    fn permit(&mut self, request: &Request) -> Permit;
}

// ===========================================================================
// C05 — the provider seam
// ===========================================================================

/// One frame from a provider run. A stream fragment and a final result are
/// different things and are different variants, because C05 requires them to
/// be distinguished (스트림 단편과 최종 결과를 구별한다).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Event {
    /// The provider acknowledged *this* request and issued a receipt. Without
    /// one of these, nothing that follows belongs to a known request.
    Acknowledged { receipt: ReceiptId },
    /// An ordered fragment. `index` starts at 0 and must advance by exactly one.
    Chunk {
        receipt: ReceiptId,
        index: u64,
        text: String,
    },
    /// The one validated terminal: the result, for an attempt, under a receipt.
    Terminal {
        receipt: ReceiptId,
        attempt: AttemptId,
        text: String,
        usage: Usage,
    },
    /// The provider refused. `detail` is the provider's own words and is
    /// **never** surfaced by this module (see `Outcome`).
    ProviderRejected { kind: RejectionKind, detail: String },
    /// Contact was lost mid-run. Whatever arrived before it still stands.
    Disconnected,
    /// The process ended with this status. On its own it proves nothing —
    /// notably, `0` does not mean the request was answered.
    ProcessExit { code: i32 },
}

/// The provider refusal categories this module distinguishes. C05 requires
/// 미설치 / 미인증 / 한도 / 시간초과 / 해석 실패 to stay apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RejectionKind {
    NotInstalled,
    NotAuthenticated,
    QuotaExhausted,
    TimedOut,
    Unparseable,
}

impl RejectionKind {
    /// A stable token. The provider's own `detail` never appears here.
    pub fn code(self) -> &'static str {
        match self {
            Self::NotInstalled => "not_installed",
            Self::NotAuthenticated => "not_authenticated",
            Self::QuotaExhausted => "quota_exhausted",
            Self::TimedOut => "timed_out",
            Self::Unparseable => "unparseable",
        }
    }

    /// The same vocabulary, read back. Nothing else is a rejection reason.
    fn parse(text: &str) -> Option<Self> {
        Some(match text {
            "not_installed" => Self::NotInstalled,
            "not_authenticated" => Self::NotAuthenticated,
            "quota_exhausted" => Self::QuotaExhausted,
            "timed_out" => Self::TimedOut,
            "unparseable" => Self::Unparseable,
            _ => return None,
        })
    }
}

/// The synthetic transport seam. One call, one run's frames.
pub(crate) trait ProviderPort {
    /// Send the request and return the frames the run produced.
    ///
    /// The run is driven once. There is no retry parameter and no resend
    /// method, because after dispatch a repeat is indistinguishable from the
    /// first attempt having worked (C05-R, C09).
    fn dispatch(&mut self, request: &Request, grant: &ScopedGrant) -> Vec<Event>;
}

// ===========================================================================
// The outcome
// ===========================================================================

/// What a run may be claimed to have been.
///
/// `Completed` is reachable only through one validated terminal. Everything
/// uncertain is `Unknown`, which is C09's to adjudicate — not something this
/// module resolves, and never something it retries (전송 후 불명은 C09로).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Completed {
        attempt: AttemptId,
        receipt: ReceiptId,
        text: String,
        /// Ordered, as received and verified.
        chunks: Vec<String>,
        usage: Usage,
    },
    /// Authentication is required. Names *what* must be authenticated so a
    /// human can act, with no paid call, no login attempt and no other
    /// provider tried (C05-X).
    MissingAuth { provider: ProviderId },
    /// The run was refused for a reason that is not missing authentication.
    Rejected { kind: RejectionKind },
    /// The policy boundary said no. Zero sends happened.
    NotPermitted { permit: Permit },
    /// Contact was lost after something had already arrived. The partial text
    /// is preserved exactly as received and the request is not re-sent (C05-R).
    Interrupted { partial: Vec<String> },
    /// Cancelled by the caller. Takes precedence over any resume (C09).
    Cancelled { partial: Vec<String> },
    /// Not determinable from what was observed.
    Unknown { reason: UnknownReason },
}

/// Why an outcome could not be settled. Every one of these is a *reason to
/// read further evidence*, never a reason to send the request again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnknownReason {
    /// The run ended — possibly with status 0 — and the provider never
    /// acknowledged the request. A clean exit is not an answer (C05 핵심).
    NoAcknowledgement,
    /// A frame arrived carrying a receipt this run was not issued.
    ReceiptMismatch,
    /// Chunks did not arrive in order, or an index repeated.
    ChunkOrderBroken,
    /// The terminal named a different attempt than the one that asked.
    AttemptMismatch,
    /// More than one terminal arrived for one request.
    DuplicateTerminal,
    /// A chunk arrived after the terminal that was supposed to end the run.
    FrameAfterTerminal,
    /// The run produced no terminal at all, and no disconnect to explain it.
    NoTerminal,
    /// This request was already dispatched and its outcome is not settled, so
    /// it is not sent again (C05-R).
    AlreadySent,
    /// This `(task, attempt)` already reached a validated terminal. It is
    /// finished, and settlement does not reopen it: a repeat would be a second
    /// paid call for one approval (C05 중복 방지, Boundaries.md §2).
    AlreadyAnswered,
}

impl UnknownReason {
    /// A stable token. No provider text, no prompt, no credential.
    pub fn code(self) -> &'static str {
        match self {
            UnknownReason::NoAcknowledgement => "no_acknowledgement",
            UnknownReason::ReceiptMismatch => "receipt_mismatch",
            UnknownReason::ChunkOrderBroken => "chunk_order_broken",
            UnknownReason::AttemptMismatch => "attempt_mismatch",
            UnknownReason::DuplicateTerminal => "duplicate_terminal",
            UnknownReason::FrameAfterTerminal => "frame_after_terminal",
            UnknownReason::NoTerminal => "no_terminal",
            UnknownReason::AlreadySent => "already_sent",
            UnknownReason::AlreadyAnswered => "already_answered",
        }
    }
}

impl fmt::Display for UnknownReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

// ===========================================================================
// The run
// ===========================================================================

/// Drives one request against one provider, once.
pub(crate) struct ProviderRun<P: PolicyPort, T: ProviderPort> {
    policy: P,
    transport: T,
    /// The approval plan that is current *now*. A grant against an older plan
    /// is stale (C08-B).
    current_plan: u64,
    cancelled: bool,
    /// How many times anything was handed to the transport. Asserted on: a
    /// refusal has to mean nothing was sent.
    sends: u32,
    /// Chunks from the last dispatch, held **together with the request that
    /// produced them**. The identity is the point: a partial belongs to one
    /// request, and handing A's bytes back as B's partial is the same
    /// misattribution `judge` refuses frame by frame, one level up. Cleared on
    /// settlement, and never returned for a request that is not the one stored
    /// (C05-R 부분 결과를 보존, M4 B1 + M6 B1).
    last_partial: Option<(Request, Vec<String>)>,
    /// Set once a request has been dispatched without reaching a validated
    /// terminal. While it is set the request is **not** sent again: counting
    /// sends was never a constraint on them (M4 B2).
    awaiting_settlement: bool,
    /// Every `(task, attempt)` whose dispatch reached a validated terminal.
    ///
    /// Settlement does **not** clear this. `awaiting_settlement` guards a send
    /// whose outcome is still open, and an adjudicator may legitimately release
    /// it; an attempt that was *answered* is finished, and releasing that would
    /// be a second paid call for one approval — the duplicate C05's 중복 방지
    /// exists to stop (Boundaries.md §2). Recording the attempt, not the whole
    /// request, is deliberate: a different prompt under an answered attempt is
    /// the same duplicate, and a replay of a prior attempt is caught by the
    /// same rule. A genuinely new attempt is not in here and is unaffected.
    answered: Vec<AttemptId>,
}
impl<P: PolicyPort, T: ProviderPort> ProviderRun<P, T> {
    pub(crate) fn new(policy: P, transport: T, current_plan: u64) -> Self {
        Self {
            policy,
            transport,
            current_plan,
            cancelled: false,
            sends: 0,
            last_partial: None,
            awaiting_settlement: false,
            answered: Vec::new(),
        }
    }

    /// Settle the outcome of a dispatch that did not reach a validated
    /// terminal.
    ///
    /// The caller has established what actually happened — by reading
    /// evidence, as C09 requires — and takes responsibility for that judgement.
    /// Only this unblocks a further dispatch. Nothing in this module settles an
    /// outcome on its own, and nothing settles on elapsed time or a retry
    /// count: there is no blind retry path to reach.
    pub(crate) fn settle(&mut self) {
        self.awaiting_settlement = false;
        // Adjudicated bytes are released: keeping them is only something to
        // hand back by mistake later.
        self.last_partial = None;
    }

    /// Cancel. Checked before anything else on every subsequent call, so a
    /// cancelled run cannot be resumed into a fresh dispatch (C09: 취소 또는
    /// 철회는 자동 재개보다 우선한다).
    pub(crate) fn cancel(&mut self) {
        self.cancelled = true;
    }

    /// How many times the transport was handed a request. The assertion
    /// surface for every "zero sends" requirement.
    pub(crate) fn sends(&self) -> u32 {
        self.sends
    }

    /// The retained partial, but only if it was produced by *this* request.
    ///
    /// The whole `Request` is compared, not just the attempt: the same id at a
    /// different attempt is a different request, and so is the same attempt
    /// asking something else. `Outcome::Cancelled` carries no receipt or
    /// attempt, so a caller could not detect a misattribution from the value —
    /// which is why it is refused here rather than reported.
    fn partial_of(&self, request: &Request) -> Vec<String> {
        match &self.last_partial {
            Some((owner, chunks)) if owner == request => chunks.clone(),
            _ => Vec::new(),
        }
    }

    /// Does this grant cover *this* request, right now?
    ///
    /// Returns the `Permit` that explains the refusal rather than a bool: a
    /// grant for another provider, a grant against a superseded plan, and a
    /// grant that simply does not cover a paid call are three different things
    /// to tell the caller, and flattening them would hide which approval is
    /// actually missing (C08-B, C08-X).
    fn scope_failure(&self, request: &Request, grant: &ScopedGrant) -> Option<Permit> {
        if grant.provider != request.provider || grant.attempt != request.attempt {
            return Some(Permit::WrongSession);
        }
        if grant.plan != self.current_plan {
            return Some(Permit::Stale {
                granted_plan: grant.plan,
                current_plan: self.current_plan,
            });
        }
        if request.needs_paid_call && !grant.covers_paid_call {
            return Some(Permit::OutOfScope);
        }
        // Handing a request to a provider *is* sending it off the machine:
        // there is no local-only dispatch on this seam. A grant that does not
        // cover an external send therefore cannot authorise any dispatch, paid
        // or free, and the refusal lands here — before `sends` is touched, so
        // nothing leaves (C08 범위 밖, Boundaries.md).
        if !grant.covers_external_send {
            return Some(Permit::OutOfScope);
        }
        None
    }
}

impl<P: PolicyPort, T: ProviderPort> ProviderRun<P, T> {
    /// Run the request once and say what may honestly be claimed about it.
    ///
    /// The gates are ordered so that a refusal costs nothing: cancellation,
    /// then the unsettled-send guard, then permission, then scope — all before
    /// the transport exists in the story. Only then is the request dispatched,
    /// exactly once, and only then are the frames judged.
    pub(crate) fn execute(&mut self, request: &Request) -> Outcome {
        let grant = match self.authorize(request) {
            Ok(g) => g,
            Err(outcome) => return *outcome,
        };
        self.dispatch_authorized(request, &grant)
    }

    /// Every gate that must pass before a request may be sent, and nothing
    /// else: no send happens here, and no state is changed by a refusal.
    ///
    /// Split out of `execute` so a durable caller can place its reservation
    /// *between* authorisation and the send without restating any gate
    /// (G05: 게시 직전 소유권 확인). The order is unchanged.
    fn authorize(&mut self, request: &Request) -> Result<ScopedGrant, Box<Outcome>> {
        if self.cancelled {
            // Cancellation outranks everything, settled or not — and it hands
            // back what had already arrived rather than discarding it.
            return Err(Box::new(Outcome::Cancelled {
                partial: self.partial_of(request),
            }));
        }
        // One dispatch per settlement. A request that went out and did not come
        // back with a validated terminal is not re-sent to find out what
        // happened: that is a second paid call for one approval, and it is
        // indistinguishable from the first having worked (C05-R).
        if self.awaiting_settlement {
            return Err(Box::new(unknown(UnknownReason::AlreadySent)));
        }
        // Already answered: a distinct category, and a louder one. `AlreadySent`
        // says the outcome is open; this says it is closed, and no adjudication
        // reopens it (Boundaries.md §2).
        if self.answered.contains(&request.attempt) {
            return Err(Box::new(unknown(UnknownReason::AlreadyAnswered)));
        }

        // Asked immediately before the send, every time: C08 requires the same
        // scope to be reconfirmed at the point of use, so no answer is cached.
        let grant = match self.policy.permit(request) {
            Permit::Granted(g) => g,
            other => return Err(Box::new(Outcome::NotPermitted { permit: other })),
        };
        if let Some(permit) = self.scope_failure(request, &grant) {
            return Err(Box::new(Outcome::NotPermitted { permit }));
        }
        Ok(grant)
    }

    /// The send itself, for a request `authorize` has already cleared.
    fn dispatch_authorized(&mut self, request: &Request, grant: &ScopedGrant) -> Outcome {
        self.sends += 1;
        let events = self.transport.dispatch(request, grant);
        let outcome = judge(request, &events);

        // What this module is willing to vouch for as "arrived". A completion's
        // chunks and an interruption's partial were both validated on the way
        // in; an `Unknown` means the stream itself did not hold together, so
        // there is no partial to stand behind and none is invented.
        self.last_partial = match &outcome {
            Outcome::Completed { chunks, .. } => Some((request.clone(), chunks.clone())),
            Outcome::Interrupted { partial } => Some((request.clone(), partial.clone())),
            _ => None,
        };
        // Anything short of a validated terminal leaves the request unsettled.
        self.awaiting_settlement = !matches!(outcome, Outcome::Completed { .. });
        if matches!(outcome, Outcome::Completed { .. }) {
            // Answered. Recorded before the outcome is handed back, so no
            // caller sequence can get a second dispatch in.
            self.answered.push(request.attempt.clone());
        }
        outcome
    }
}

/// Turn observed frames into the one claim they support.
///
/// Free-standing rather than a method: it reads only the request and the
/// frames — it never touched `self` — and the advisory JSON route in
/// [`dispatch`] has no transport and no policy port to instantiate. Moving it
/// out is what lets that route reuse **this** reducer instead of restating its
/// transitions somewhere else.
pub(crate) fn judge(request: &Request, events: &[Event]) -> Outcome {
    // A provider refusal explains the whole run, so it is read first: a
    // run that was refused for want of credentials should say so, not
    // complain that the frames it never got were malformed.
    if let Some(outcome) = rejection(request, events) {
        return outcome;
    }

    let mut receipt: Option<&ReceiptId> = None;
    let mut chunks: Vec<String> = Vec::new();
    let mut next_index: u64 = 0;
    let mut terminal: Option<(&ReceiptId, &String, &Usage)> = None;

    for event in events {
        match event {
            Event::Acknowledged { receipt: r } => {
                if receipt.is_some() {
                    // Two receipts means the frames no longer identify one
                    // request, and this module will not guess which.
                    return unknown(UnknownReason::ReceiptMismatch);
                }
                receipt = Some(r);
            }
            Event::Chunk {
                receipt: r,
                index,
                text,
            } => {
                let Some(ack) = receipt else {
                    return unknown(UnknownReason::NoAcknowledgement);
                };
                if terminal.is_some() {
                    return unknown(UnknownReason::FrameAfterTerminal);
                }
                if r != ack {
                    return unknown(UnknownReason::ReceiptMismatch);
                }
                // Exactly one more than the last: a gap, a repeat and a
                // reversal are all "this is not the stream I was sent".
                if *index != next_index {
                    return unknown(UnknownReason::ChunkOrderBroken);
                }
                next_index += 1;
                chunks.push(text.clone());
            }
            Event::Terminal {
                receipt: r,
                attempt,
                text,
                usage,
            } => {
                let Some(ack) = receipt else {
                    return unknown(UnknownReason::NoAcknowledgement);
                };
                if terminal.is_some() {
                    return unknown(UnknownReason::DuplicateTerminal);
                }
                if r != ack {
                    return unknown(UnknownReason::ReceiptMismatch);
                }
                // The acknowledged current attempt, explicitly: a result
                // for another attempt settles nothing about this one.
                if *attempt != request.attempt {
                    return unknown(UnknownReason::AttemptMismatch);
                }
                terminal = Some((r, text, usage));
            }
            Event::Disconnected => {
                // Whatever arrived stands, and is not promoted to a
                // result. The request is not sent again (C05-R).
                return match terminal {
                    Some((r, text, usage)) => completed(request, r, text, chunks, usage),
                    None => Outcome::Interrupted { partial: chunks },
                };
            }
            // Never evidence of anything, at any status. A clean exit is
            // the false positive this whole module exists to refuse.
            Event::ProcessExit { .. } => {}
            Event::ProviderRejected { .. } => {}
        }
    }

    match (receipt, terminal) {
        (Some(_), Some((r, text, usage))) => completed(request, r, text, chunks, usage),
        // Acknowledged, then nothing that ends it and no disconnect to
        // explain the silence.
        (Some(_), None) => unknown(UnknownReason::NoTerminal),
        // Never acknowledged: whatever the process did, the provider never
        // said it had this request.
        (None, _) => unknown(UnknownReason::NoAcknowledgement),
    }
}

/// The first provider refusal, if the run was refused.
///
/// The provider's own `detail` is dropped here and never reaches an
/// outcome: it is the one place a credential, an endpoint or an internal
/// message would otherwise escape. What survives is the category, and for
/// a missing credential, the name of what must be authenticated — enough
/// for a human to act on, with no paid call, no login attempt and no other
/// provider substituted (C05-X).
fn rejection(request: &Request, events: &[Event]) -> Option<Outcome> {
    events.iter().find_map(|event| match event {
        Event::ProviderRejected { kind, .. } => Some(match kind {
            RejectionKind::NotAuthenticated => Outcome::MissingAuth {
                provider: request.provider.clone(),
            },
            other => Outcome::Rejected { kind: *other },
        }),
        _ => None,
    })
}

fn unknown(reason: UnknownReason) -> Outcome {
    Outcome::Unknown { reason }
}

/// The only constructor of a completion, so there is exactly one place where
/// "this run finished" can be said — and it needs a receipt, a validated
/// terminal and the usage as reported, never as assumed.
fn completed(
    request: &Request,
    receipt: &ReceiptId,
    text: &str,
    chunks: Vec<String>,
    usage: &Usage,
) -> Outcome {
    Outcome::Completed {
        attempt: request.attempt.clone(),
        receipt: receipt.clone(),
        text: text.to_string(),
        chunks,
        usage: usage.clone(),
    }
}

// ===========================================================================
// The durable reservation seam (G05 / G06)
// ===========================================================================
//
// A reservation is taken **before** any external action and released only after
// a confirmed success, so a crash between the two leaves `Pending` rather than
// nothing — and `Pending` blocks, it does not resume. The key is
// `task + attempt + kind`; the provider is deliberately not part of it, because
// changing provider is a new approval, never a second run of the same attempt.
//
// This trait is exactly the API of `crate::attempt_store::Journal` (Unix). It
// is a trait and not a direct call for two reasons: that module is another
// owner's and is not in this tree yet, and a seam lets the tests use a double
// with no file system at all. When it lands, the whole wiring is one impl —
// `impl AttemptJournal for crate::attempt_store::Journal`, forwarding three
// methods and mapping its error — and no caller here changes.

/// How far a `(task, attempt, kind)` has got, as the journal records it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Stage {
    /// Nothing is recorded. The only stage from which work may start.
    Absent,
    /// Reserved and not completed: either in flight, or interrupted. Both read
    /// the same from here, which is the point — nothing distinguishes "still
    /// running" from "died mid-call", so neither may be retried.
    Pending,
    /// Reserved, done, and confirmed done.
    Completed,
    /// Started, and a trusted independent reconciliation could not determine
    /// what happened. Still started: the gate stays closed, and this is a
    /// label rather than an exit — never a reason to act again.
    Unresolved,
}

/// The journal refused or could not answer. Opaque on purpose: no path, no
/// errno, no payload reaches a caller or an outcome through this type.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct JournalRefusal;

/// Durable, exclusive reservation of one `(task, attempt, kind)`.
///
/// Every method takes `&self`: a reservation is a fact in the file system, not
/// state in this process, and that is what makes it survive a restart.
pub(crate) trait AttemptJournal {
    /// Create the reservation durably and exclusively. `Err` means **not
    /// reserved** — already there, or unknown — and the caller must not act.
    fn reserve(&self, task: &str, attempt: &str, kind: &str) -> Result<(), JournalRefusal>;

    /// Record a confirmed success. Called only after the result is in hand.
    fn complete(&self, task: &str, attempt: &str, kind: &str) -> Result<(), JournalRefusal>;

    /// What the journal records. An `Err` is never read as `Absent`.
    fn status(&self, task: &str, attempt: &str, kind: &str) -> Result<Stage, JournalRefusal>;

    /// Reserve **and promise** that a departure will be recorded before the
    /// action is performed (store9's `reserve_write_ahead`).
    ///
    /// Defaulted to plain `reserve`, so a journal that does not implement the
    /// promise keeps working and its rows read `Unknown` rather than
    /// `NotSent` — which is the honest answer for a gate nobody promised
    /// anything about.
    fn reserve_write_ahead(
        &self,
        task: &str,
        attempt: &str,
        kind: &str,
    ) -> Result<(), JournalRefusal> {
        self.reserve(task, attempt, kind)
    }

    /// Record that **the action is now leaving** — after every refusal check
    /// and immediately before the IO, and nowhere else.
    ///
    /// Defaulted to `Ok(())`: a journal without the record cannot fail to
    /// write it, and `dispatch` below then answers `Unknown`, so no caller
    /// mistakes a missing promise for proof that nothing was sent.
    fn mark_dispatched(
        &self,
        _task: &str,
        _attempt: &str,
        _kind: &str,
    ) -> Result<(), JournalRefusal> {
        Ok(())
    }

    /// Did anything leave? **The durable replacement for the `in_flight`
    /// map.**
    ///
    /// The controller's finding: `in_flight` is process memory, and the engine
    /// is one process per request, so on the op surface the settle half always
    /// started with an empty map and answered `submission_not_sent` even for a
    /// keystroke that was sent and whose answer was lost. This question is
    /// answered from records on disk, so a process that was not there can ask
    /// it.
    ///
    /// Defaulted to `Unknown` — never `NotSent`. The absence of a record
    /// nobody promised to write proves nothing.
    fn dispatch(
        &self,
        _task: &str,
        _attempt: &str,
        _kind: &str,
    ) -> Result<crate::attempt_dispatch::Dispatch, JournalRefusal> {
        Ok(crate::attempt_dispatch::Dispatch::Unknown)
    }
}

/// The `kind` this module reserves under. One word, fixed here so a caller
/// cannot widen or rename the namespace.
pub(crate) const KIND_PROVIDER: &str = "provider";

/// The real journal is the acceptance implementation.
///
/// `crate::attempt_store::Journal` does the durable `O_EXCL` create and the
/// `fsync` of file and parent; none of that is restated here. Its typed
/// `JournalError` is collapsed to the opaque refusal on purpose: this module
/// must not act on *why* the journal would not answer, only that it did not.
/// Every error is a refusal, `Io` and `Corrupt` included — neither is absence.
#[cfg(unix)]
impl AttemptJournal for crate::attempt_store::Journal {
    fn reserve(&self, task: &str, attempt: &str, kind: &str) -> Result<(), JournalRefusal> {
        crate::attempt_store::Journal::reserve(self, task, attempt, kind)
            .map_err(|_| JournalRefusal)
    }

    fn complete(&self, task: &str, attempt: &str, kind: &str) -> Result<(), JournalRefusal> {
        crate::attempt_store::Journal::complete(self, task, attempt, kind)
            .map_err(|_| JournalRefusal)
    }

    fn status(&self, task: &str, attempt: &str, kind: &str) -> Result<Stage, JournalRefusal> {
        match crate::attempt_store::Journal::status(self, task, attempt, kind) {
            Ok(crate::attempt_store::Stage::Absent) => Ok(Stage::Absent),
            Ok(crate::attempt_store::Stage::Pending) => Ok(Stage::Pending),
            Ok(crate::attempt_store::Stage::Completed) => Ok(Stage::Completed),
            Ok(crate::attempt_store::Stage::Unresolved) => Ok(Stage::Unresolved),
            Err(_) => Err(JournalRefusal),
        }
    }

    // store9's three. Forwarded, with the same error mapping: nothing about a
    // path, an errno or a payload reaches a caller through `JournalRefusal`.
    fn reserve_write_ahead(
        &self,
        task: &str,
        attempt: &str,
        kind: &str,
    ) -> Result<(), JournalRefusal> {
        crate::attempt_store::Journal::reserve_write_ahead(self, task, attempt, kind)
            .map_err(|_| JournalRefusal)
    }

    fn mark_dispatched(&self, task: &str, attempt: &str, kind: &str) -> Result<(), JournalRefusal> {
        crate::attempt_store::Journal::mark_dispatched(self, task, attempt, kind)
            .map_err(|_| JournalRefusal)
    }

    fn dispatch(
        &self,
        task: &str,
        attempt: &str,
        kind: &str,
    ) -> Result<crate::attempt_store::Dispatch, JournalRefusal> {
        crate::attempt_store::Journal::dispatch(self, task, attempt, kind)
            .map_err(|_| JournalRefusal)
    }
}

/// Which host one provider is allowed to be reached at, fixed at bootstrap.
///
/// The confused-deputy fix (W4c). A permit says "egress to this host is
/// allowed"; it does not say *which provider* that host is. Without a binding
/// fixed outside the request, a caller holding any permitted egress can point a
/// dispatch at a different provider, or a provider at a different host, and the
/// engine has no way to notice: both answers it gave were true about what it was
/// asked.
///
/// So the mapping is constructed by the process that builds the run — never
/// read from a payload, never chosen per call, and with no fallback: a provider
/// that is not the bound one has no host here, and that is a refusal rather
/// than a default.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProviderHostBinding {
    provider: ProviderId,
    host: String,
}

impl ProviderHostBinding {
    /// Bind one provider to one host. Trusted because the embedder states it;
    /// nothing in a request can reach this constructor.
    pub(crate) fn new(provider: ProviderId, host: &str) -> Self {
        Self {
            provider,
            host: host.to_string(),
        }
    }

    /// The host for this provider, or `None` when the provider is not the one
    /// bound. `None` is a refusal — there is no second lookup to try.
    fn host_for(&self, provider: &ProviderId) -> Option<&str> {
        (*provider == self.provider).then_some(self.host.as_str())
    }
}

/// A provider run whose dispatch is gated by a durable reservation.
///
/// The only side-effecting entry point in this module. It wraps — rather than
/// replaces — `ProviderRun`: every in-memory gate still applies first, the
/// policy and scope checks still run immediately before the send, and the
/// reservation sits in the one place it can mean anything, *between* the last
/// authorisation and the dispatch itself.
///
/// Not `pub`: there is no published way to reach the side-effecting path, and
/// the advisory `dispatch` route below cannot reach this type at all.
pub(crate) struct DurableProviderRun<P: PolicyPort, T: ProviderPort, J: AttemptJournal> {
    run: ProviderRun<P, T>,
    journal: J,
    /// Fixed at construction: see [`ProviderHostBinding`].
    binding: ProviderHostBinding,
}

impl<P: PolicyPort, T: ProviderPort, J: AttemptJournal> DurableProviderRun<P, T, J> {
    pub(crate) fn new(run: ProviderRun<P, T>, journal: J, binding: ProviderHostBinding) -> Self {
        Self {
            run,
            journal,
            binding,
        }
    }

    /// How many times the transport was handed a request. Zero after any
    /// refusal, which is the assertion every gate here is checked by.
    pub(crate) fn sends(&self) -> u32 {
        self.run.sends()
    }

    /// Dispatch once, durably reserved, or refuse.
    ///
    /// Order: in-memory gates and the policy/scope checks (`authorize`), then
    /// the journal, then the send. The journal is asked **after** authority so
    /// an unauthorised request leaves no trace, and **before** the send so a
    /// crash cannot lose the fact that one went out.
    ///
    /// Every journal answer other than `Absent` refuses, and so does every
    /// journal *error*: a status that could not be read is not an absence, and
    /// a reservation that could not be taken is not a reservation. Nothing here
    /// retries, clears, or waits — the uncertainty is handed back as `Unknown`
    /// for C09 to adjudicate, exactly as an unsettled send is.
    pub(crate) fn execute_durable(
        &mut self,
        request: &Request,
        strict: &mut crate::policy::StrictScope<'_>,
        ask: &crate::policy::Request,
    ) -> Outcome {
        let grant = match self.run.authorize(request) {
            Ok(g) => g,
            Err(outcome) => return *outcome,
        };

        // A strict caller answers for exactly one scope. An `ask` naming
        // another is not something this handle may decide, and the scope is
        // compared here rather than trusted from the request (C08).
        if ask.scope != *strict.scope() {
            return Outcome::NotPermitted {
                permit: Permit::WrongSession,
            };
        }
        // W4c, the confused deputy. Authority is for one attempt, one action and
        // one target; the work is a different value, and nothing has so far
        // required the two to describe the same thing. Four conditions, all
        // exact, all before a reservation or a send, and none of them with a
        // fallback:
        //
        // 1. the scope the permit is for names *this* request's task and
        //    attempt — a permit for `a-1` is not authority over `a-2`;
        // 2. the action is an egress and nothing else, so a genuinely permitted
        //    read cannot be offered as the authority for a send;
        // 3. the host is the one bound to this provider at bootstrap, not one
        //    the caller chose and the engine happened to allow;
        // 4. the provider is the bound one, since a host authorised for one
        //    provider is not a licence to talk to another.
        if ask.scope.task != request.attempt.task || ask.scope.attempt != request.attempt.attempt {
            return Outcome::NotPermitted {
                permit: Permit::WrongSession,
            };
        }
        let crate::policy::Action::Egress { host } = &ask.action else {
            // Any other capability is foreign to a dispatch, however real it is.
            return Outcome::NotPermitted {
                permit: Permit::OutOfScope,
            };
        };
        let Some(bound) = self.binding.host_for(&request.provider) else {
            return Outcome::NotPermitted {
                permit: Permit::WrongSession,
            };
        };
        if host != bound {
            return Outcome::NotPermitted {
                permit: Permit::OutOfScope,
            };
        }
        // The real engine decides: capability, target and the scope's currently
        // valid enforceable evidence, all of it. Nothing is cached and nothing
        // is derived from caller input — the permit is the engine's own.
        let permit = match strict.evaluate(ask) {
            crate::policy::Decision::Allow(permit) => permit,
            // Asked and unanswered is not permission, and a denial is a denial.
            // Neither sends, and neither is retried here.
            crate::policy::Decision::AwaitingApproval(_) => {
                return Outcome::NotPermitted {
                    permit: Permit::Absent,
                }
            }
            crate::policy::Decision::Deny(_) => {
                return Outcome::NotPermitted {
                    permit: Permit::OutOfScope,
                }
            }
        };
        let task = &request.attempt.task;
        let attempt = &request.attempt.attempt;

        match self.journal.status(task, attempt, KIND_PROVIDER) {
            Ok(Stage::Absent) => {}
            // Reserved earlier and never confirmed. Indistinguishable from a
            // run still in flight, so it is the `AlreadySent` case — across a
            // restart, where this process's own flag is gone.
            Ok(Stage::Pending) => return unknown(UnknownReason::AlreadySent),
            // Answered once already, in this process or a previous one.
            Ok(Stage::Completed) => return unknown(UnknownReason::AlreadyAnswered),
            // Started, and adjudicated as undeterminable. The strongest reason
            // of all not to send: somebody already looked and could not tell. Reported
            // as already sent, because that is the one thing known to be true.
            Ok(Stage::Unresolved) => return unknown(UnknownReason::AlreadySent),
            // Could not be read. Treated as "may already have happened".
            Err(JournalRefusal) => return unknown(UnknownReason::AlreadySent),
        }
        if self.journal.reserve(task, attempt, KIND_PROVIDER).is_err() {
            // Lost the race, or could not make the record durable. Either way
            // this call does not own the attempt and sends nothing.
            return unknown(UnknownReason::AlreadySent);
        }

        // Spent as late as it can be: the last thing before the adapter is
        // touched. `consume` re-checks enforceability, so evidence that expired
        // or was revoked since `evaluate` stops the send here rather than
        // authorising it on a stale answer.
        if strict.consume(&permit).is_err() {
            // The reservation stands and the action did not happen. Deliberate:
            // a reservation that cannot be spent is adjudicated, never silently
            // released (see W4b.md, residual boundaries).
            return Outcome::NotPermitted {
                permit: Permit::Revoked,
            };
        }

        let outcome = self.run.dispatch_authorized(request, &grant);

        // Completion is recorded only for a validated terminal — the same bar
        // `Outcome::Completed` already sets. Anything else leaves the
        // reservation `Pending`: uncertain state is never cleared, and a failed
        // `complete` is not allowed to turn into a false "done" either.
        if matches!(outcome, Outcome::Completed { .. })
            && self.journal.complete(task, attempt, KIND_PROVIDER).is_err()
        {
            // The answer arrived; the record of it did not. Reported as
            // uncertain rather than as the completion we cannot vouch for.
            return unknown(UnknownReason::AlreadySent);
        }
        outcome
    }
}

// ===========================================================================
// The advisory JSON route — op "provider-result"
// ===========================================================================
//
// An evidence check, and nothing else. It is handed frames somebody already
// observed and answers what they support. It starts no provider, contacts
// nothing, authenticates nothing, spawns no daemon and retries nothing: a
// request is never built from the payload and never sent, because the payload
// carries no prompt and this route has no transport to send one on.
//
// Malformed or extra input is refused with one static token,
// `"invalid_provider_evidence"` — never the payload, never a field name, never
// the provider's own words. What comes back is a status and, when the answer is
// not a confirmed terminal, a stable reason token.

/// The one refusal token. No payload is echoed through it, ever.
const INVALID: &str = "invalid_provider_evidence";

/// Longest identifier accepted. Evidence, not storage: an id longer than this
/// is a malformed payload rather than something to hold on to.
const MAX_ID: usize = 256;

/// Most frames one run's evidence may carry. A bound, so a payload cannot make
/// this route do unbounded work.
const MAX_EVENTS: usize = 1024;

/// Decide what observed frames support. Advisory: nothing is started, nothing
/// is contacted, no completion, authentication or grant is claimed.
pub(crate) fn dispatch(payload: &Value) -> Result<Value, &'static str> {
    let (request, events) = parse_evidence(payload)?;
    Ok(render(judge(&request, &events)))
}

/// Strictly read `{task, attempt, provider, events}` — those four keys, no
/// others — into the reducer's own types.
///
/// The `Request` built here is an *identity*, not something sendable: there is
/// no prompt in the payload and none is invented, and `needs_paid_call` is
/// false because this route will not be making any call, paid or otherwise.
fn parse_evidence(payload: &Value) -> Result<(Request, Vec<Event>), &'static str> {
    let obj = payload.as_object().ok_or(INVALID)?;
    if obj.len() != 4 {
        return Err(INVALID);
    }
    let task = ident(obj.get("task"))?;
    let attempt = ident(obj.get("attempt"))?;
    let provider = ident(obj.get("provider"))?;
    let frames = obj.get("events").and_then(Value::as_array).ok_or(INVALID)?;
    if frames.len() > MAX_EVENTS {
        return Err(INVALID);
    }

    let request = Request {
        provider: ProviderId(provider),
        attempt: AttemptId {
            task: task.clone(),
            attempt: attempt.clone(),
        },
        prompt: String::new(),
        needs_paid_call: false,
    };

    let events = frames
        .iter()
        .map(parse_event)
        .collect::<Result<Vec<Event>, _>>()?;
    Ok((request, events))
}

/// One observed frame, strictly: the exact keys its kind allows, and no more.
///
/// A `terminal` carries its **own** task and attempt, which is the point — the
/// reducer compares them with the request's and reports `attempt_mismatch`, so
/// they are passed through untouched rather than assumed to match. Nothing
/// carries text: `chunk` and `terminal` get an empty one, because the payload
/// has no text field and this route invents no content.
fn parse_event(frame: &Value) -> Result<Event, &'static str> {
    let obj = frame.as_object().ok_or(INVALID)?;
    let kind = obj.get("kind").and_then(Value::as_str).ok_or(INVALID)?;
    let expect = |n: usize| if obj.len() == n { Ok(()) } else { Err(INVALID) };

    Ok(match kind {
        "ack" => {
            expect(2)?;
            Event::Acknowledged {
                receipt: ReceiptId(ident(obj.get("receipt"))?),
            }
        }
        "chunk" => {
            expect(3)?;
            Event::Chunk {
                receipt: ReceiptId(ident(obj.get("receipt"))?),
                index: index_of(obj.get("index"))?,
                text: String::new(),
            }
        }
        "terminal" => {
            expect(4)?;
            Event::Terminal {
                receipt: ReceiptId(ident(obj.get("receipt"))?),
                attempt: AttemptId {
                    task: ident(obj.get("task"))?,
                    attempt: ident(obj.get("attempt"))?,
                },
                text: String::new(),
                usage: Usage::NotReported,
            }
        }
        "exit" => {
            expect(2)?;
            let code = obj.get("code").and_then(Value::as_i64).ok_or(INVALID)?;
            Event::ProcessExit {
                code: i32::try_from(code).map_err(|_| INVALID)?,
            }
        }
        "disconnected" => {
            expect(1)?;
            Event::Disconnected
        }
        "rejected" => {
            expect(2)?;
            let reason = obj.get("reason").and_then(Value::as_str).ok_or(INVALID)?;
            Event::ProviderRejected {
                kind: RejectionKind::parse(reason).ok_or(INVALID)?,
                // The provider's own words are not in the payload and are not
                // reconstructed: there is nothing here that could leak.
                detail: String::new(),
            }
        }
        _ => return Err(INVALID),
    })
}

/// A nonempty, bounded identifier string. Anything else is malformed.
fn ident(value: Option<&Value>) -> Result<String, &'static str> {
    let text = value.and_then(Value::as_str).ok_or(INVALID)?;
    if text.is_empty() || text.len() > MAX_ID {
        return Err(INVALID);
    }
    Ok(text.to_string())
}

/// A chunk index: a non-negative integer JSON can hold exactly, within the
/// frame bound. The origin and the step are M10's to enforce — the reducer
/// requires 0 first and exactly one more each time — so nothing is normalised
/// or renumbered here.
fn index_of(value: Option<&Value>) -> Result<u64, &'static str> {
    let n = value.and_then(Value::as_u64).ok_or(INVALID)?;
    if n > MAX_EVENTS as u64 {
        return Err(INVALID);
    }
    Ok(n)
}

/// `Outcome` → the three statuses this route may answer with.
///
/// `Completed` is the only thing that may be reported as an observed terminal,
/// and even then the wording is deliberate: a terminal was *observed*, which is
/// not a claim that the work completed, that anybody authenticated, or that a
/// grant exists. Nothing from the frames themselves — no text, no chunk, no
/// provider detail — is carried out.
fn render(outcome: Outcome) -> Value {
    match outcome {
        Outcome::Completed { .. } => json!({ "status": "terminal_observed" }),
        Outcome::MissingAuth { .. } => {
            json!({ "status": "rejected", "reason": "not_authenticated" })
        }
        Outcome::Rejected { kind } => json!({ "status": "rejected", "reason": kind.code() }),
        Outcome::Unknown { reason } => json!({ "status": "unknown", "reason": reason.code() }),
        // A disconnect after something arrived. The reducer keeps the partial;
        // this route does not surface it, and says only that the evidence ended
        // before a terminal rather than pretending there was none at all.
        Outcome::Interrupted { .. } => {
            json!({ "status": "unknown", "reason": "disconnected_before_terminal" })
        }
        // Unreachable from here: both need a run that this route never has — no
        // policy port is consulted and no request is ever dispatched. Refused
        // rather than described, so an impossible state cannot answer.
        Outcome::NotPermitted { .. } | Outcome::Cancelled { .. } => {
            json!({ "status": "unknown", "reason": "unsupported_evidence" })
        }
    }
}

// ===========================================================================
// Tests — synthetic doubles only. No provider, no network, no credential.
// ===========================================================================

#[cfg(test)]
mod tests {
    use super::*;

    const PROVIDER: &str = "synthetic-a";
    const OTHER_PROVIDER: &str = "synthetic-b";
    const PLAN: u64 = 3;

    fn attempt() -> AttemptId {
        AttemptId {
            task: "1384".into(),
            attempt: "a-1".into(),
        }
    }

    fn other_attempt() -> AttemptId {
        AttemptId {
            task: "1384".into(),
            attempt: "a-2".into(),
        }
    }

    fn request() -> Request {
        Request {
            provider: ProviderId(PROVIDER.into()),
            attempt: attempt(),
            prompt: "dummy prompt".into(),
            needs_paid_call: true,
        }
    }

    fn grant() -> ScopedGrant {
        ScopedGrant {
            provider: ProviderId(PROVIDER.into()),
            attempt: attempt(),
            plan: PLAN,
            covers_paid_call: true,
            covers_external_send: true,
        }
    }

    /// A policy double that answers exactly what the test set, and counts how
    /// often it was asked — C08 requires the check immediately before the send,
    /// so "was it asked at all" is itself an assertion.
    struct MockPolicy {
        answer: Permit,
        asked: u32,
    }

    impl MockPolicy {
        fn granting() -> Self {
            Self {
                answer: Permit::Granted(grant()),
                asked: 0,
            }
        }

        fn answering(answer: Permit) -> Self {
            Self { answer, asked: 0 }
        }
    }

    impl PolicyPort for MockPolicy {
        fn permit(&mut self, _request: &Request) -> Permit {
            self.asked += 1;
            self.answer.clone()
        }
    }

    /// A provider double: it replays a scripted frame list and records every
    /// dispatch it was given, so "nothing was sent" and "sent once" are both
    /// observable facts rather than inferences.
    struct MockProvider {
        script: Vec<Event>,
        dispatched: Vec<(ProviderId, AttemptId)>,
    }

    impl MockProvider {
        fn new(script: Vec<Event>) -> Self {
            Self {
                script,
                dispatched: Vec::new(),
            }
        }
    }

    impl ProviderPort for MockProvider {
        fn dispatch(&mut self, request: &Request, grant: &ScopedGrant) -> Vec<Event> {
            // A dispatch that reached here must carry a grant for exactly this
            // request; the double refuses to pretend otherwise.
            assert_eq!(
                grant.provider, request.provider,
                "grant is for this provider"
            );
            assert_eq!(grant.attempt, request.attempt, "grant is for this attempt");
            self.dispatched
                .push((request.provider.clone(), request.attempt.clone()));
            self.script.clone()
        }
    }

    fn receipt() -> ReceiptId {
        ReceiptId("rcpt-1".into())
    }

    fn run(script: Vec<Event>) -> ProviderRun<MockPolicy, MockProvider> {
        ProviderRun::new(MockPolicy::granting(), MockProvider::new(script), PLAN)
    }

    /// The happy script: acknowledged, two ordered chunks, one terminal.
    fn good_script(usage: Usage) -> Vec<Event> {
        vec![
            Event::Acknowledged { receipt: receipt() },
            Event::Chunk {
                receipt: receipt(),
                index: 0,
                text: "first".into(),
            },
            Event::Chunk {
                receipt: receipt(),
                index: 1,
                text: "second".into(),
            },
            Event::Terminal {
                receipt: receipt(),
                attempt: attempt(),
                text: "firstsecond".into(),
                usage,
            },
            Event::ProcessExit { code: 0 },
        ]
    }

    // ------------------------------------------------------------- C05-N

    #[test]
    fn c05_n_two_ordered_chunks_and_one_validated_terminal_carry_the_attempt() {
        let mut r = run(good_script(Usage::Reported {
            input_units: 11,
            output_units: 22,
        }));
        let got = r.execute(&request());
        match got {
            Outcome::Completed {
                attempt: a,
                receipt: rc,
                text,
                chunks,
                usage,
            } => {
                assert_eq!(a, attempt(), "the terminal names this attempt");
                assert_eq!(rc, receipt(), "under the acknowledged receipt");
                assert_eq!(chunks, vec!["first".to_string(), "second".to_string()]);
                assert_eq!(text, "firstsecond");
                assert_eq!(
                    usage,
                    Usage::Reported {
                        input_units: 11,
                        output_units: 22
                    }
                );
            }
            other => panic!("expected completion, got {other:?}"),
        }
        assert_eq!(r.sends(), 1, "sent exactly once");
    }

    // ------------------------------------------------------------- C05-X / C09

    #[test]
    fn a_clean_exit_without_an_acknowledgement_is_not_a_completion() {
        // The process started and exited 0, and nothing else happened. That is
        // the single most tempting false positive in this contract.
        let mut r = run(vec![Event::ProcessExit { code: 0 }]);
        assert_eq!(
            r.execute(&request()),
            Outcome::Unknown {
                reason: UnknownReason::NoAcknowledgement
            }
        );
    }

    #[test]
    fn chunks_without_an_acknowledgement_prove_nothing_either() {
        let mut r = run(vec![
            Event::Chunk {
                receipt: receipt(),
                index: 0,
                text: "first".into(),
            },
            Event::ProcessExit { code: 0 },
        ]);
        assert_eq!(
            r.execute(&request()),
            Outcome::Unknown {
                reason: UnknownReason::NoAcknowledgement
            }
        );
    }

    #[test]
    fn c05_x_an_unauthenticated_provider_names_what_to_authenticate_only() {
        let mut r = run(vec![
            Event::ProviderRejected {
                kind: RejectionKind::NotAuthenticated,
                detail: "api key sk-SECRET-123 rejected by edge-7".into(),
            },
            Event::ProcessExit { code: 1 },
        ]);
        let got = r.execute(&request());
        assert_eq!(
            got,
            Outcome::MissingAuth {
                provider: ProviderId(PROVIDER.into())
            },
            "the answer says what needs authenticating, and nothing else"
        );
        // No credential, no provider prose, no prompt reaches the outcome.
        let rendered = format!("{got:?}");
        assert!(
            !rendered.contains("sk-SECRET-123"),
            "no credential is surfaced"
        );
        assert!(
            !rendered.contains("edge-7"),
            "no raw provider error is surfaced"
        );
        assert!(!rendered.contains("dummy prompt"), "no prompt is echoed");
        assert!(
            !rendered.contains(OTHER_PROVIDER),
            "no other provider is involved"
        );
    }

    #[test]
    fn a_human_login_banner_is_never_read_as_authentication() {
        // The provider says, in prose, that someone is logged in — and then
        // refuses. Prose is not an authorisation fact (C07/C08).
        let mut r = run(vec![
            Event::Chunk {
                receipt: receipt(),
                index: 0,
                text: "Logged in as dummy-user (plan: pro). Authenticated.".into(),
            },
            Event::ProviderRejected {
                kind: RejectionKind::NotAuthenticated,
                detail: "no credential".into(),
            },
        ]);
        assert_eq!(
            r.execute(&request()),
            Outcome::MissingAuth {
                provider: ProviderId(PROVIDER.into())
            },
            "a login banner does not make an unauthenticated run authenticated"
        );
    }

    #[test]
    fn other_rejections_keep_their_own_kind() {
        for kind in [
            RejectionKind::NotInstalled,
            RejectionKind::QuotaExhausted,
            RejectionKind::TimedOut,
            RejectionKind::Unparseable,
        ] {
            let mut r = run(vec![Event::ProviderRejected {
                kind,
                detail: "secret-detail".into(),
            }]);
            let got = r.execute(&request());
            assert_eq!(got, Outcome::Rejected { kind });
            assert!(!format!("{got:?}").contains("secret-detail"));
        }
    }

    // -------------------------------------------------- frame validation

    #[test]
    fn a_frame_under_another_receipt_does_not_belong_to_this_run() {
        let mut r = run(vec![
            Event::Acknowledged { receipt: receipt() },
            Event::Chunk {
                receipt: ReceiptId("rcpt-OTHER".into()),
                index: 0,
                text: "first".into(),
            },
            Event::Terminal {
                receipt: receipt(),
                attempt: attempt(),
                text: "first".into(),
                usage: Usage::NotReported,
            },
        ]);
        assert_eq!(
            r.execute(&request()),
            Outcome::Unknown {
                reason: UnknownReason::ReceiptMismatch
            }
        );
    }

    #[test]
    fn a_terminal_for_another_attempt_settles_nothing_about_this_one() {
        let mut r = run(vec![
            Event::Acknowledged { receipt: receipt() },
            Event::Terminal {
                receipt: receipt(),
                attempt: other_attempt(),
                text: "done".into(),
                usage: Usage::NotReported,
            },
        ]);
        assert_eq!(
            r.execute(&request()),
            Outcome::Unknown {
                reason: UnknownReason::AttemptMismatch
            }
        );
    }

    #[test]
    fn chunk_indices_must_advance_by_exactly_one() {
        let broken = |a: u64, b: u64| {
            vec![
                Event::Acknowledged { receipt: receipt() },
                Event::Chunk {
                    receipt: receipt(),
                    index: a,
                    text: "first".into(),
                },
                Event::Chunk {
                    receipt: receipt(),
                    index: b,
                    text: "second".into(),
                },
                Event::Terminal {
                    receipt: receipt(),
                    attempt: attempt(),
                    text: "firstsecond".into(),
                    usage: Usage::NotReported,
                },
            ]
        };
        // A gap, a repeat, a reversal, and a stream that does not start at 0.
        for (a, b) in [(0, 2), (0, 0), (1, 0), (1, 2)] {
            let mut r = run(broken(a, b));
            assert_eq!(
                r.execute(&request()),
                Outcome::Unknown {
                    reason: UnknownReason::ChunkOrderBroken
                },
                "indices {a},{b} are not an ordered stream"
            );
        }
    }

    #[test]
    fn duplicate_terminals_and_late_frames_are_refused() {
        let terminal = || Event::Terminal {
            receipt: receipt(),
            attempt: attempt(),
            text: "done".into(),
            usage: Usage::NotReported,
        };
        let mut twice = run(vec![
            Event::Acknowledged { receipt: receipt() },
            terminal(),
            terminal(),
        ]);
        assert_eq!(
            twice.execute(&request()),
            Outcome::Unknown {
                reason: UnknownReason::DuplicateTerminal
            }
        );

        let mut late = run(vec![
            Event::Acknowledged { receipt: receipt() },
            terminal(),
            Event::Chunk {
                receipt: receipt(),
                index: 0,
                text: "after the end".into(),
            },
        ]);
        assert_eq!(
            late.execute(&request()),
            Outcome::Unknown {
                reason: UnknownReason::FrameAfterTerminal
            }
        );
    }

    #[test]
    fn a_duplicate_acknowledgement_is_not_a_second_run() {
        let mut r = run(vec![
            Event::Acknowledged { receipt: receipt() },
            Event::Acknowledged {
                receipt: ReceiptId("rcpt-2".into()),
            },
            Event::Terminal {
                receipt: receipt(),
                attempt: attempt(),
                text: "done".into(),
                usage: Usage::NotReported,
            },
        ]);
        assert_eq!(
            r.execute(&request()),
            Outcome::Unknown {
                reason: UnknownReason::ReceiptMismatch
            },
            "a second receipt means the frames no longer identify one request"
        );
        assert_eq!(r.sends(), 1, "and still only one dispatch happened");
    }

    // ------------------------------------------------------------- C05-B

    #[test]
    fn c05_b_unreported_usage_stays_unconfirmed_and_is_never_zero() {
        let mut r = run(good_script(Usage::NotReported));
        match r.execute(&request()) {
            Outcome::Completed { usage, .. } => {
                assert_eq!(usage, Usage::NotReported, "absent usage is not 0");
                assert!(
                    !matches!(usage, Usage::Reported { .. }),
                    "a number was not invented for it"
                );
            }
            other => panic!("expected completion, got {other:?}"),
        }
    }

    // ------------------------------------------------------------- C05-R

    #[test]
    fn c05_r_a_disconnect_after_the_first_chunk_preserves_the_partial() {
        let mut r = run(vec![
            Event::Acknowledged { receipt: receipt() },
            Event::Chunk {
                receipt: receipt(),
                index: 0,
                text: "first".into(),
            },
            Event::Disconnected,
        ]);
        assert_eq!(
            r.execute(&request()),
            Outcome::Interrupted {
                partial: vec!["first".to_string()]
            },
            "what arrived is kept; it is not promoted to a result"
        );
        assert_eq!(r.sends(), 1, "and the request is not sent again");
    }

    #[test]
    fn c05_r_a_disconnect_before_anything_arrived_is_not_an_interruption_with_data() {
        let mut r = run(vec![
            Event::Acknowledged { receipt: receipt() },
            Event::Disconnected,
        ]);
        assert_eq!(
            r.execute(&request()),
            Outcome::Interrupted { partial: vec![] }
        );
    }

    #[test]
    fn cancellation_takes_precedence_and_sends_nothing_afterwards() {
        let mut r = run(good_script(Usage::NotReported));
        r.cancel();
        assert_eq!(
            r.execute(&request()),
            Outcome::Cancelled { partial: vec![] },
            "a cancelled run is not dispatched at all"
        );
        assert_eq!(r.sends(), 0, "zero sends after cancellation");

        // And a cancellation that lands mid-run outranks the resume path: the
        // partial is kept and nothing is re-sent (C09: 취소는 자동 재개보다 우선).
        let mut mid = run(vec![
            Event::Acknowledged { receipt: receipt() },
            Event::Chunk {
                receipt: receipt(),
                index: 0,
                text: "first".into(),
            },
            Event::Disconnected,
        ]);
        let first = mid.execute(&request());
        assert_eq!(
            first,
            Outcome::Interrupted {
                partial: vec!["first".to_string()]
            }
        );
        mid.cancel();
        assert_eq!(
            mid.execute(&request()),
            Outcome::Cancelled {
                partial: vec!["first".to_string()]
            },
            "the partial really is kept — a caller holding only this outcome \
             must still have the bytes C05-R requires preserved"
        );
        assert_eq!(mid.sends(), 1, "the cancelled retry sent nothing");
    }

    // ----------------------------------------------- C07 / C08 — zero sends

    #[test]
    fn every_unusable_permission_results_in_zero_sends() {
        let cases = [
            Permit::Absent,
            Permit::Stale {
                granted_plan: PLAN - 1,
                current_plan: PLAN,
            },
            Permit::Revoked,
            Permit::WrongSession,
        ];
        for answer in cases {
            let mut r = ProviderRun::new(
                MockPolicy::answering(answer.clone()),
                MockProvider::new(good_script(Usage::NotReported)),
                PLAN,
            );
            let got = r.execute(&request());
            assert_eq!(
                got,
                Outcome::NotPermitted {
                    permit: answer.clone()
                },
                "the reason is kept distinct, not flattened"
            );
            assert_eq!(r.sends(), 0, "{answer:?} sent nothing");
            // Not a completion, not an unknown: an unmade call is not uncertain.
            assert!(!matches!(got, Outcome::Completed { .. }));
            assert!(!matches!(got, Outcome::Unknown { .. }));
        }
    }

    #[test]
    fn a_grant_for_another_provider_or_attempt_does_not_authorise_this_one() {
        // The policy answers `Granted`, but with a grant whose scope is not
        // this request's. A near-miss grant is not a grant (C08).
        let wrong_provider = ScopedGrant {
            provider: ProviderId(OTHER_PROVIDER.into()),
            ..grant()
        };
        let wrong_attempt = ScopedGrant {
            attempt: other_attempt(),
            ..grant()
        };
        let stale_plan = ScopedGrant {
            plan: PLAN - 1,
            ..grant()
        };
        for g in [wrong_provider, wrong_attempt, stale_plan] {
            let mut r = ProviderRun::new(
                MockPolicy::answering(Permit::Granted(g)),
                MockProvider::new(good_script(Usage::NotReported)),
                PLAN,
            );
            assert!(
                matches!(r.execute(&request()), Outcome::NotPermitted { .. }),
                "an out-of-scope grant authorises nothing"
            );
            assert_eq!(r.sends(), 0);
        }
    }

    #[test]
    fn a_paid_call_without_a_paid_grant_is_not_sent() {
        let unpaid = ScopedGrant {
            covers_paid_call: false,
            ..grant()
        };
        let mut r = ProviderRun::new(
            MockPolicy::answering(Permit::Granted(unpaid)),
            MockProvider::new(good_script(Usage::NotReported)),
            PLAN,
        );
        assert!(matches!(
            r.execute(&request()),
            Outcome::NotPermitted { .. }
        ));
        assert_eq!(r.sends(), 0, "no paid call happened");
    }

    #[test]
    fn unknown_reasons_are_stable_tokens_without_caller_data() {
        for reason in [
            UnknownReason::NoAcknowledgement,
            UnknownReason::ReceiptMismatch,
            UnknownReason::ChunkOrderBroken,
            UnknownReason::AttemptMismatch,
            UnknownReason::DuplicateTerminal,
            UnknownReason::FrameAfterTerminal,
            UnknownReason::NoTerminal,
        ] {
            let code = reason.code();
            assert_eq!(code, reason.to_string());
            assert!(code.chars().all(|c| c.is_ascii_lowercase() || c == '_'));
        }
    }

    // ------------------------------------------------- M4 B1 (lost partial)

    #[test]
    fn m4_b1_a_cancellation_carries_the_partial_it_claims_to_keep() {
        // `Cancelled.partial` was always built empty, so the type promised
        // bytes it could not carry: a caller holding only the cancellation had
        // lost everything that had arrived (C05-R 부분 결과를 보존).
        let mut r = run(vec![
            Event::Acknowledged { receipt: receipt() },
            Event::Chunk {
                receipt: receipt(),
                index: 0,
                text: "first".into(),
            },
            Event::Chunk {
                receipt: receipt(),
                index: 1,
                text: "second".into(),
            },
            Event::Disconnected,
        ]);
        assert_eq!(
            r.execute(&request()),
            Outcome::Interrupted {
                partial: vec!["first".to_string(), "second".to_string()]
            }
        );
        r.cancel();
        assert_eq!(
            r.execute(&request()),
            Outcome::Cancelled {
                partial: vec!["first".to_string(), "second".to_string()]
            },
            "what arrived before the cancellation is still in hand"
        );
        assert_eq!(r.sends(), 1, "and nothing was sent to obtain it");
    }

    #[test]
    fn m4_b1_a_cancellation_before_any_dispatch_carries_nothing() {
        let mut r = run(good_script(Usage::NotReported));
        r.cancel();
        assert_eq!(
            r.execute(&request()),
            Outcome::Cancelled { partial: vec![] },
            "an empty partial here is the truth, not a discarded one"
        );
        assert_eq!(r.sends(), 0);
    }

    // ------------------------------------------ M4 B2 (accidental resend)

    #[test]
    fn m4_b2_a_second_execute_after_an_unsettled_send_is_refused() {
        // `sends` only counted; nothing recorded that the request had already
        // been dispatched, so a second `execute` re-entered the transport and
        // sent a duplicate — a second paid call for one approval. C05-R:
        // 완료 여부 확인 전 동일 요청을 다시 보내지 않는다.
        let mut r = run(vec![
            Event::Acknowledged { receipt: receipt() },
            Event::Chunk {
                receipt: receipt(),
                index: 0,
                text: "first".into(),
            },
            Event::Disconnected,
        ]);
        assert_eq!(
            r.execute(&request()),
            Outcome::Interrupted {
                partial: vec!["first".to_string()]
            }
        );
        assert_eq!(
            r.execute(&request()),
            Outcome::Unknown {
                reason: UnknownReason::AlreadySent
            },
            "the outcome is unsettled, so the request is not sent again"
        );
        assert_eq!(r.sends(), 1, "exactly one dispatch, not two");
    }

    #[test]
    fn m4_b2_every_unsettled_outcome_blocks_a_resend() {
        // Each of these left the request dispatched without a validated
        // terminal, so each one blocks until the caller settles it.
        let scripts = vec![
            vec![Event::ProcessExit { code: 0 }],
            vec![
                Event::Acknowledged { receipt: receipt() },
                Event::Acknowledged {
                    receipt: ReceiptId("rcpt-2".into()),
                },
            ],
            vec![
                Event::Acknowledged { receipt: receipt() },
                Event::Disconnected,
            ],
            vec![Event::ProviderRejected {
                kind: RejectionKind::QuotaExhausted,
                detail: "secret".into(),
            }],
        ];
        for script in scripts {
            let mut r = run(script);
            let first = r.execute(&request());
            assert!(!matches!(first, Outcome::Completed { .. }));
            assert_eq!(
                r.execute(&request()),
                Outcome::Unknown {
                    reason: UnknownReason::AlreadySent
                },
                "after {first:?} the request must not be re-sent"
            );
            assert_eq!(r.sends(), 1);
        }
    }

    #[test]
    fn m4_b2_settling_permits_one_further_attempt_and_cancel_still_wins() {
        let mut r = run(vec![
            Event::Acknowledged { receipt: receipt() },
            Event::Disconnected,
        ]);
        assert_eq!(
            r.execute(&request()),
            Outcome::Interrupted { partial: vec![] }
        );
        assert_eq!(
            r.execute(&request()),
            Outcome::Unknown {
                reason: UnknownReason::AlreadySent
            }
        );

        // The caller (C09) read the evidence and adjudicated. Only then may the
        // request be dispatched again — the unblocking is an act of the
        // adjudicator, never something this module decides on its own.
        r.settle();
        assert_eq!(
            r.execute(&request()),
            Outcome::Interrupted { partial: vec![] }
        );
        assert_eq!(r.sends(), 2, "one further dispatch, after settlement only");

        // And cancellation still outranks everything, settled or not.
        r.cancel();
        assert_eq!(
            r.execute(&request()),
            Outcome::Cancelled { partial: vec![] }
        );
        assert_eq!(r.sends(), 2, "the cancelled call sent nothing");
    }

    #[test]
    fn m4_b2_a_completed_run_needs_no_settlement() {
        let mut r = run(good_script(Usage::NotReported));
        assert!(matches!(r.execute(&request()), Outcome::Completed { .. }));
        assert_eq!(r.sends(), 1);
    }

    // --------------------------------- M6 B1 (a partial belongs to a request)

    /// A second, clearly distinct request: different attempt, same task.
    fn request_b() -> Request {
        Request {
            provider: ProviderId(PROVIDER.into()),
            attempt: other_attempt(),
            prompt: "a different dummy prompt".into(),
            needs_paid_call: true,
        }
    }

    #[test]
    fn m6_b1_a_retained_partial_is_never_handed_back_under_another_request() {
        // `last_partial` belonged to the run object rather than to a request
        // and was never cleared, so A's bytes came back as B's partial — with
        // nothing in `Cancelled` for a caller to detect it by. This is the
        // misattribution `judge` already refuses frame by frame (a terminal for
        // another attempt settles nothing about this one), one level up.
        let mut r = run(vec![
            Event::Acknowledged { receipt: receipt() },
            Event::Chunk {
                receipt: receipt(),
                index: 0,
                text: "A-SECRET".into(),
            },
            Event::Disconnected,
        ]);
        assert_eq!(
            r.execute(&request()),
            Outcome::Interrupted {
                partial: vec!["A-SECRET".to_string()]
            }
        );
        r.settle();
        r.cancel();
        assert_eq!(
            r.execute(&request_b()),
            Outcome::Cancelled { partial: vec![] },
            "request A's bytes are not request B's partial"
        );
    }

    #[test]
    fn m6_b1_a_completed_answer_is_not_re_presented_as_another_partial() {
        // Sharpest after a completion: a finished answer's chunks offered as
        // some other request's partial.
        let mut r = run(good_script(Usage::NotReported));
        assert!(matches!(r.execute(&request()), Outcome::Completed { .. }));
        r.cancel();
        assert_eq!(
            r.execute(&request_b()),
            Outcome::Cancelled { partial: vec![] },
            "a completed answer is not another request's partial"
        );
    }

    #[test]
    fn m6_b1_the_same_id_at_a_different_attempt_is_a_different_request() {
        // Same task, same provider, different attempt: not the same request, so
        // the retained bytes are not its partial either.
        let mut r = run(vec![
            Event::Acknowledged { receipt: receipt() },
            Event::Chunk {
                receipt: receipt(),
                index: 0,
                text: "A-SECRET".into(),
            },
            Event::Disconnected,
        ]);
        assert!(matches!(r.execute(&request()), Outcome::Interrupted { .. }));
        let same_prompt_other_attempt = Request {
            attempt: other_attempt(),
            ..request()
        };
        r.settle();
        r.cancel();
        assert_eq!(
            r.execute(&same_prompt_other_attempt),
            Outcome::Cancelled { partial: vec![] }
        );
    }

    #[test]
    fn m6_b1_settling_drops_the_retained_partial() {
        // After settlement the bytes have been adjudicated; keeping them
        // around only creates something to hand back by mistake.
        let mut r = run(vec![
            Event::Acknowledged { receipt: receipt() },
            Event::Chunk {
                receipt: receipt(),
                index: 0,
                text: "A-SECRET".into(),
            },
            Event::Disconnected,
        ]);
        assert!(matches!(r.execute(&request()), Outcome::Interrupted { .. }));
        r.settle();
        r.cancel();
        assert_eq!(
            r.execute(&request()),
            Outcome::Cancelled { partial: vec![] },
            "settled bytes are not re-offered, not even for the same request"
        );
    }

    #[test]
    fn m6_b1_an_unsettled_cancellation_still_returns_its_own_partial() {
        // The M4 B1 guarantee stands for the request that produced the bytes.
        let mut r = run(vec![
            Event::Acknowledged { receipt: receipt() },
            Event::Chunk {
                receipt: receipt(),
                index: 0,
                text: "first".into(),
            },
            Event::Disconnected,
        ]);
        assert!(matches!(r.execute(&request()), Outcome::Interrupted { .. }));
        r.cancel();
        assert_eq!(
            r.execute(&request()),
            Outcome::Cancelled {
                partial: vec!["first".to_string()]
            }
        );
    }

    // ──────────────────────── durable reservation (G05/G06, C05-R) ──────────

    use std::cell::RefCell;
    use std::collections::BTreeMap;
    use std::rc::Rc;

    /// A stand-in for `crate::attempt_store::Journal`, private to these tests.
    ///
    /// It is **not** a file system and does not pretend to be: what it models is
    /// the one property the real journal exists to provide — that the record
    /// outlives the client that made it. The `Rc` is shared between two client
    /// instances to stand for "the same directory, after a restart". No real
    /// store was staged for this cut (`../in/w4store` is absent), so this double
    /// is the only journal here; the real file is still to come.
    /// `(task, attempt, kind)` → stage, shared between client instances.
    type Entries = Rc<RefCell<BTreeMap<(String, String, String), Stage>>>;

    #[derive(Clone, Default)]
    struct FakeJournal {
        entries: Entries,
        /// Make `status` unreadable, to check an error is not read as absence.
        blind: bool,
        /// Gates reserved **with the write-ahead promise** (store9).
        promised: std::cell::RefCell<std::collections::BTreeSet<(String, String, String)>>,
        /// Gates with a recorded departure — "the action is now leaving".
        departed: std::cell::RefCell<std::collections::BTreeSet<(String, String, String)>>,
    }

    impl FakeJournal {
        fn key(task: &str, attempt: &str, kind: &str) -> (String, String, String) {
            (task.into(), attempt.into(), kind.into())
        }
    }

    impl AttemptJournal for FakeJournal {
        fn reserve(&self, task: &str, attempt: &str, kind: &str) -> Result<(), JournalRefusal> {
            let mut e = self.entries.borrow_mut();
            let k = Self::key(task, attempt, kind);
            if e.contains_key(&k) {
                return Err(JournalRefusal); // exclusive create, as O_EXCL is
            }
            e.insert(k, Stage::Pending);
            Ok(())
        }

        fn complete(&self, task: &str, attempt: &str, kind: &str) -> Result<(), JournalRefusal> {
            let mut e = self.entries.borrow_mut();
            match e.get_mut(&Self::key(task, attempt, kind)) {
                Some(stage) => {
                    *stage = Stage::Completed;
                    Ok(())
                }
                None => Err(JournalRefusal),
            }
        }

        /// store9's promise: recorded, then the ordinary reservation. A
        /// reservation never exists without the promise, which is what lets
        /// the absence of a departure mean something.
        fn reserve_write_ahead(
            &self,
            task: &str,
            attempt: &str,
            kind: &str,
        ) -> Result<(), JournalRefusal> {
            self.reserve(task, attempt, kind)?;
            self.promised
                .borrow_mut()
                .insert(Self::key(task, attempt, kind));
            Ok(())
        }

        fn mark_dispatched(
            &self,
            task: &str,
            attempt: &str,
            kind: &str,
        ) -> Result<(), JournalRefusal> {
            let k = Self::key(task, attempt, kind);
            if !self.entries.borrow().contains_key(&k) {
                return Err(JournalRefusal); // NotStarted: never a lie
            }
            if !self.departed.borrow_mut().insert(k) {
                return Err(JournalRefusal); // AlreadyDispatched: no replay
            }
            Ok(())
        }

        fn dispatch(
            &self,
            task: &str,
            attempt: &str,
            kind: &str,
        ) -> Result<crate::attempt_dispatch::Dispatch, JournalRefusal> {
            // The answer, not the store that records it: a double needs the
            // plain data and nothing of the platform the store rests on.
            use crate::attempt_dispatch::Dispatch;
            let k = Self::key(task, attempt, kind);
            if self.departed.borrow().contains(&k) {
                return Ok(Dispatch::Sent);
            }
            // Never `NotSent` without the promise: the absence of a record
            // nobody undertook to write proves nothing.
            if self.promised.borrow().contains(&k) || !self.entries.borrow().contains_key(&k) {
                Ok(Dispatch::NotSent)
            } else {
                Ok(Dispatch::Unknown)
            }
        }

        fn status(&self, task: &str, attempt: &str, kind: &str) -> Result<Stage, JournalRefusal> {
            if self.blind {
                return Err(JournalRefusal);
            }
            Ok(*self
                .entries
                .borrow()
                .get(&Self::key(task, attempt, kind))
                .unwrap_or(&Stage::Absent))
        }
    }

    /// Grants exactly what is asked — provider and attempt both — so a test can
    /// show which parts of a request the *journal* key ignores.
    struct AnyRequestPolicy;

    impl PolicyPort for AnyRequestPolicy {
        fn permit(&mut self, request: &Request) -> Permit {
            Permit::Granted(ScopedGrant {
                provider: request.provider.clone(),
                attempt: request.attempt.clone(),
                ..grant()
            })
        }
    }

    // ─── real policy evidence and a real journal root, for the W4b gates ────

    use crate::policy::{
        Action, Capability, EnforcementBootstrap, EnforcementVerifier, Grant, Lifetime, Platform,
        PolicyEngine, Scope, VerifierId,
    };
    use std::collections::BTreeSet;

    const HOST: &str = "provider.invalid";
    const TARGET: &str = HOST;
    const CHANGE: &str = "chg-1";
    const APPROVER: &str = "the-operator";
    const VERIFIER: &str = "synthetic-probe";

    fn policy_scope() -> Scope {
        Scope::new("1384", "coder", "r75link-1", "a-1")
    }

    fn egress_ask() -> crate::policy::Request {
        crate::policy::Request {
            scope: policy_scope(),
            action: Action::Egress { host: HOST.into() },
            change: Some(CHANGE.into()),
            revision: 1,
        }
    }

    /// A trusted probe standing in for a real boundary check. It is the
    /// *verifier* that is synthetic, never the engine: every decision below is
    /// made by the real `PolicyEngine`.
    struct Probe {
        id: VerifierId,
        confined: BTreeSet<Capability>,
    }

    impl Probe {
        fn new(id: &str, confined: &[Capability]) -> Self {
            Self {
                id: VerifierId(id.to_string()),
                confined: confined.iter().copied().collect(),
            }
        }
    }

    impl EnforcementVerifier for Probe {
        fn id(&self) -> VerifierId {
            self.id.clone()
        }
        fn probe(&self, _scope: &Scope, _platform: Platform) -> BTreeSet<Capability> {
            self.confined.clone()
        }
    }

    const OTHER_HOST: &str = "second.invalid";

    fn grant_two_hosts() -> Grant {
        let mut g = grant_for_egress();
        g.hosts.insert(OTHER_HOST.to_string());
        g
    }

    fn grant_for_egress() -> Grant {
        Grant {
            read_roots: BTreeSet::new(),
            write_roots: BTreeSet::new(),
            tools: BTreeSet::new(),
            hosts: [HOST.to_string()].into_iter().collect(),
            outbox: None,
        }
    }

    /// A real engine with a real declared grant and real installed enforceable
    /// evidence for `policy_scope()`.
    fn engine_with_evidence(confined: &[Capability]) -> PolicyEngine {
        engine_with_evidence_granting(confined, grant_for_egress())
    }

    /// The same, with a grant the test chooses.
    fn engine_with_evidence_granting(confined: &[Capability], grant: Grant) -> PolicyEngine {
        engine_consenting(confined, grant, &[TARGET])
    }

    /// The same, consenting to every target named — so a refusal in a test
    /// cannot be mistaken for a missing user decision.
    fn engine_consenting(confined: &[Capability], grant: Grant, targets: &[&str]) -> PolicyEngine {
        let mut engine = PolicyEngine::with_enforcement(
            Platform::Linux,
            [VerifierId(VERIFIER.to_string())],
            Box::new(crate::policy::SystemClock::new()),
            // The prober is handed over once, at bootstrap, and the engine owns
            // it from there: there is no per-call parameter through which
            // another could be substituted (W4bApi, "The change").
            EnforcementBootstrap::new(
                Box::new(Probe::new(VERIFIER, confined)),
                Lifetime::from_millis(60_000).unwrap(),
            ),
        );
        assert!(engine.declare(policy_scope(), grant).accepted());
        engine
            .probe_enforcement(&policy_scope(), Lifetime::from_millis(60_000).unwrap())
            .expect("evidence installed");
        // Egress, a tool spawn and any other mutating action cross a user
        // decision boundary (C08), so the real engine answers
        // `AwaitingApproval` until a decision is on record. The decision is
        // recorded here, by an approver who is not the worker — silence never
        // approves, and nothing in these tests approves on the caller's behalf.
        // pol7: a decision must name the act it answers. Every target here is an
        // egress host, so each is recorded as the egress it is — an act-blind
        // record authorises nothing now, for any capability.
        for target in targets {
            engine.consent_mut().record_for(
                crate::policy::ActKey::for_action(
                    &Action::Egress {
                        host: (*target).to_string(),
                    },
                    CHANGE,
                    1,
                ),
                crate::policy::ConsentState::Approved {
                    approver: APPROVER.to_string(),
                },
            );
        }
        engine
    }

    /// A private journal root: a real directory, `0700`, canonical, created
    /// exclusively under this build's own target dir — never beside the
    /// sources, never a shared temp dir, never a home. Pid and a counter in the
    /// name so parallel tests cannot collide.
    #[cfg(unix)]
    fn journal_root() -> std::path::PathBuf {
        use std::sync::atomic::{AtomicU32, Ordering};
        static NEXT: AtomicU32 = AtomicU32::new(0);
        // The test binary lives in `<target>/debug/deps`, so its own build
        // directory is two levels up. No env var is trusted and no shared temp
        // directory is used.
        let exe = std::env::current_exe().expect("test binary path");
        let base = exe
            .parent()
            .and_then(|deps| deps.parent())
            .expect("build directory")
            .join("w4b-journal-roots");
        std::fs::create_dir_all(&base).expect("private base");
        let base = &base;
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let root = base.join(format!("journal-{}-{}", std::process::id(), n));
        std::fs::create_dir(&root).expect("exclusive journal root");
        std::fs::set_permissions(&root, std::os::unix::fs::PermissionsExt::from_mode(0o700))
            .expect("owner-only");
        std::fs::canonicalize(&root).expect("canonical root")
    }

    /// The real journal, opened on a real directory. No double.
    #[cfg(unix)]
    fn real_journal(root: &std::path::Path) -> crate::attempt_store::Journal {
        crate::attempt_store::Journal::open(root).expect("journal opens on a private root")
    }

    /// The bootstrap binding used by the fixtures: this provider may only ever
    /// reach this host. Stated here, by the test's embedder, never by a plan.
    fn host_binding() -> ProviderHostBinding {
        ProviderHostBinding::new(ProviderId(PROVIDER.into()), HOST)
    }

    /// A fresh client over the same provider and the same journal — the
    /// restart: every in-memory guard is gone, the journal is not.
    fn durable(journal: &FakeJournal) -> DurableProviderRun<MockPolicy, MockProvider, FakeJournal> {
        DurableProviderRun::new(
            ProviderRun::new(
                MockPolicy::granting(),
                MockProvider::new(good_script(Usage::NotReported)),
                PLAN,
            ),
            journal.clone(),
            host_binding(),
        )
    }

    // ─────────────────────────────────────────── Boundaries.md hardening

    #[test]
    fn a_grant_without_external_send_blocks_before_anything_is_sent() {
        let narrow = ScopedGrant {
            covers_external_send: false,
            ..grant()
        };
        let mut r = ProviderRun::new(
            MockPolicy::answering(Permit::Granted(narrow.clone())),
            MockProvider::new(good_script(Usage::NotReported)),
            PLAN,
        );
        assert_eq!(
            r.execute(&request()),
            Outcome::NotPermitted {
                permit: Permit::OutOfScope
            },
            "a provider dispatch is an external send; the grant does not cover it"
        );
        assert_eq!(r.sends(), 0, "the refusal must precede the send");
    }

    #[test]
    fn a_free_request_still_needs_the_external_send_scope() {
        let narrow = ScopedGrant {
            covers_external_send: false,
            ..grant()
        };
        let free = Request {
            needs_paid_call: false,
            ..request()
        };
        let mut r = ProviderRun::new(
            MockPolicy::answering(Permit::Granted(narrow)),
            MockProvider::new(good_script(Usage::NotReported)),
            PLAN,
        );
        assert_eq!(
            r.execute(&free),
            Outcome::NotPermitted {
                permit: Permit::OutOfScope
            },
            "unpaid is not local: it still leaves the machine"
        );
        assert_eq!(r.sends(), 0);
    }

    /// The happy script again, so a second dispatch *would* succeed if the
    /// guard let it through — the refusal is the code's, not the double's (the
    /// double replays its script on every dispatch).
    fn run_answered() -> ProviderRun<MockPolicy, MockProvider> {
        run(good_script(Usage::NotReported))
    }

    /// A policy that grants whatever attempt is asked about. Lets one run see
    /// two different attempts, which is what a replay test needs.
    struct AnyAttemptPolicy;

    impl PolicyPort for AnyAttemptPolicy {
        fn permit(&mut self, request: &Request) -> Permit {
            Permit::Granted(ScopedGrant {
                attempt: request.attempt.clone(),
                ..grant()
            })
        }
    }

    #[test]
    fn an_answered_attempt_is_not_dispatched_again() {
        let mut r = run_answered();
        assert!(matches!(r.execute(&request()), Outcome::Completed { .. }));
        assert_eq!(
            r.execute(&request()),
            Outcome::Unknown {
                reason: UnknownReason::AlreadyAnswered
            },
            "a completed request is not a free second paid call"
        );
        assert_eq!(r.sends(), 1, "exactly one dispatch for one approval");
    }

    #[test]
    fn settlement_does_not_reopen_an_answered_attempt() {
        let mut r = run_answered();
        assert!(matches!(r.execute(&request()), Outcome::Completed { .. }));
        r.settle();
        assert_eq!(
            r.execute(&request()),
            Outcome::Unknown {
                reason: UnknownReason::AlreadyAnswered
            },
            "settling an open outcome is not reopening a closed one"
        );
        assert_eq!(r.sends(), 1);
    }

    /// A provider double that answers whichever attempt asked — so one run can
    /// legitimately complete two different attempts.
    struct EchoProvider;

    impl ProviderPort for EchoProvider {
        fn dispatch(&mut self, request: &Request, _grant: &ScopedGrant) -> Vec<Event> {
            vec![
                Event::Acknowledged { receipt: receipt() },
                Event::Terminal {
                    receipt: receipt(),
                    attempt: request.attempt.clone(),
                    text: "answer".into(),
                    usage: Usage::NotReported,
                },
                Event::ProcessExit { code: 0 },
            ]
        }
    }

    #[test]
    fn a_prior_attempt_cannot_be_replayed_after_a_later_one_was_answered() {
        let mut r = ProviderRun::new(AnyAttemptPolicy, EchoProvider, PLAN);
        assert!(matches!(r.execute(&request()), Outcome::Completed { .. }));
        let later = Request {
            attempt: other_attempt(),
            ..request()
        };
        assert!(
            matches!(r.execute(&later), Outcome::Completed { .. }),
            "a genuinely new attempt is still allowed"
        );
        assert_eq!(
            r.execute(&request()),
            Outcome::Unknown {
                reason: UnknownReason::AlreadyAnswered
            },
            "the earlier attempt is finished; replaying it is a duplicate"
        );
        assert_eq!(r.sends(), 2, "two attempts, two dispatches, no replay");
    }

    #[test]
    fn a_different_prompt_under_an_answered_attempt_is_still_a_duplicate() {
        let mut r = run_answered();
        assert!(matches!(r.execute(&request()), Outcome::Completed { .. }));
        let reworded = Request {
            prompt: "dummy prompt, reworded".into(),
            ..request()
        };
        assert_eq!(
            r.execute(&reworded),
            Outcome::Unknown {
                reason: UnknownReason::AlreadyAnswered
            },
            "the approval was for the attempt, not for a prompt"
        );
        assert_eq!(r.sends(), 1);
    }

    #[test]
    fn already_answered_and_already_sent_stay_distinct_tokens() {
        assert_eq!(UnknownReason::AlreadyAnswered.code(), "already_answered");
        assert_eq!(UnknownReason::AlreadySent.code(), "already_sent");
    }

    /// One durable run over a real journal root and real policy evidence.
    #[cfg(unix)]
    fn durable_real(
        root: &std::path::Path,
    ) -> DurableProviderRun<MockPolicy, MockProvider, crate::attempt_store::Journal> {
        DurableProviderRun::new(
            ProviderRun::new(
                MockPolicy::granting(),
                MockProvider::new(good_script(Usage::NotReported)),
                PLAN,
            ),
            real_journal(root),
            host_binding(),
        )
    }

    #[cfg(unix)]
    #[test]
    fn a_completed_attempt_stays_blocked_after_an_independent_reopen() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::Egress]);

        let mut first = durable_real(&root);
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");
        assert!(matches!(
            first.execute_durable(&request(), &mut strict, &egress_ask()),
            Outcome::Completed { .. }
        ));
        assert_eq!(first.sends(), 1);
        drop(strict);
        drop(first); // client, journal handle and in-memory guards all gone

        // A genuinely independent reopen of the same directory: a new `Journal`
        // from a new `open`, in a new client, as a restart gives.
        let mut second = durable_real(&root);
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");
        assert_eq!(
            second.execute_durable(&request(), &mut strict, &egress_ask()),
            Outcome::Unknown {
                reason: UnknownReason::AlreadyAnswered
            },
            "the record is on disk, not in the process that wrote it"
        );
        assert_eq!(second.sends(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_pending_reservation_on_disk_blocks_and_is_never_resumed() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::Egress]);
        // A reservation taken and never confirmed: the crash case, on disk.
        real_journal(&root)
            .reserve("1384", "a-1", KIND_PROVIDER)
            .expect("reserved");

        let mut after_restart = durable_real(&root);
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");
        assert_eq!(
            after_restart.execute_durable(&request(), &mut strict, &egress_ask()),
            Outcome::Unknown {
                reason: UnknownReason::AlreadySent
            },
            "in flight and interrupted read the same; neither is retried"
        );
        assert_eq!(after_restart.sends(), 0, "no duplicate dispatch");
        assert_eq!(
            crate::attempt_store::Journal::status(
                &real_journal(&root),
                "1384",
                "a-1",
                KIND_PROVIDER
            ),
            Ok(crate::attempt_store::Stage::Pending),
            "uncertain state is left exactly as it was"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_reservation_does_not_cross_keys() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::Egress]);
        let mut first = durable_real(&root);
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");
        assert!(matches!(
            first.execute_durable(&request(), &mut strict, &egress_ask()),
            Outcome::Completed { .. }
        ));
        drop(strict);

        let journal = real_journal(&root);
        // Same attempt, the other gate: untouched.
        assert_eq!(
            crate::attempt_store::Journal::status(&journal, "1384", "a-1", "create"),
            Ok(crate::attempt_store::Stage::Absent),
            "the provider gate is not the create gate"
        );
        // Another attempt of the same task: untouched.
        assert_eq!(
            crate::attempt_store::Journal::status(&journal, "1384", "a-2", KIND_PROVIDER),
            Ok(crate::attempt_store::Stage::Absent)
        );
        // Another task entirely: untouched.
        assert_eq!(
            crate::attempt_store::Journal::status(&journal, "9999", "a-1", KIND_PROVIDER),
            Ok(crate::attempt_store::Stage::Absent)
        );
    }

    // ─────────────────── W4b: the authority gate (real PolicyEngine) ────────

    #[cfg(unix)]
    #[test]
    fn no_dispatch_without_a_current_permitted_capability() {
        let root = journal_root();
        // Evidence exists and is enforceable, but confines something else: the
        // capability this action needs is not actually enforced here.
        let mut engine = engine_with_evidence(&[Capability::FilesystemRead]);
        let mut r = durable_real(&root);
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");

        let outcome = r.execute_durable(&request(), &mut strict, &egress_ask());
        assert!(
            matches!(outcome, Outcome::NotPermitted { .. }),
            "the engine did not permit this action: {outcome:?}"
        );
        assert_eq!(r.sends(), 0, "nothing is sent on a denial");
        drop(strict);
        assert_eq!(
            crate::attempt_store::Journal::status(
                &real_journal(&root),
                "1384",
                "a-1",
                KIND_PROVIDER
            ),
            Ok(crate::attempt_store::Stage::Absent),
            "and no reservation is left behind by a denied request"
        );
    }

    #[cfg(unix)]
    #[test]
    fn no_dispatch_for_a_foreign_scope() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::Egress]);
        let mut r = durable_real(&root);
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");

        // The same action, asked for somebody else's scope. A strict caller is
        // bound to one scope and must not answer for another.
        let foreign = crate::policy::Request {
            scope: Scope::new("1384", "coder", "r75link-2", "a-9"),
            ..egress_ask()
        };
        let outcome = r.execute_durable(&request(), &mut strict, &foreign);
        assert!(
            matches!(outcome, Outcome::NotPermitted { .. }),
            "a foreign scope is not this scope: {outcome:?}"
        );
        assert_eq!(r.sends(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn no_dispatch_for_a_target_outside_the_grant() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::Egress]);
        let mut r = durable_real(&root);
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");

        // Right capability, undeclared host: the grant covers one host only.
        let elsewhere = crate::policy::Request {
            action: Action::Egress {
                host: "somewhere.else.invalid".into(),
            },
            ..egress_ask()
        };
        let outcome = r.execute_durable(&request(), &mut strict, &elsewhere);
        assert!(
            matches!(outcome, Outcome::NotPermitted { .. }),
            "scope is not enough; the target must be in the grant: {outcome:?}"
        );
        assert_eq!(r.sends(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_permitted_dispatch_consumes_its_permit_and_cannot_repeat() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::Egress]);
        let mut r = durable_real(&root);
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");

        assert!(matches!(
            r.execute_durable(&request(), &mut strict, &egress_ask()),
            Outcome::Completed { .. }
        ));
        assert_eq!(r.sends(), 1);
        drop(strict);
        assert_eq!(
            crate::attempt_store::Journal::status(
                &real_journal(&root),
                "1384",
                "a-1",
                KIND_PROVIDER
            ),
            Ok(crate::attempt_store::Stage::Completed),
            "a confirmed success is recorded, once"
        );
    }

    /// A clock the test moves by hand, so expiry is a fact rather than a wait.
    struct TestClock(std::cell::Cell<u64>);

    impl crate::policy::MonotonicClock for TestClock {
        fn now_ms(&self) -> u64 {
            self.0.get()
        }
    }

    #[test]
    fn expired_evidence_yields_no_strict_caller_at_all() {
        let clock = std::rc::Rc::new(std::cell::Cell::new(1_000u64));
        struct Shared(std::rc::Rc<std::cell::Cell<u64>>);
        impl crate::policy::MonotonicClock for Shared {
            fn now_ms(&self) -> u64 {
                self.0.get()
            }
        }
        let mut engine = PolicyEngine::with_enforcement(
            Platform::Linux,
            [VerifierId(VERIFIER.to_string())],
            Box::new(Shared(clock.clone())),
            EnforcementBootstrap::new(
                Box::new(Probe::new(VERIFIER, &[Capability::Egress])),
                Lifetime::from_millis(60_000).unwrap(),
            ),
        );
        assert!(engine
            .declare(policy_scope(), grant_for_egress())
            .accepted());
        engine
            .probe_enforcement(&policy_scope(), Lifetime::from_millis(5_000).unwrap())
            .expect("installed");
        assert!(
            engine.strict(&policy_scope()).is_some(),
            "valid while fresh"
        );

        clock.set(1_000 + 5_000); // the moment it expires
        assert!(
            engine.strict(&policy_scope()).is_none(),
            "expired evidence is no evidence: the side-effecting path cannot even be entered"
        );
    }

    #[test]
    fn withdrawn_evidence_yields_no_strict_caller_at_all() {
        let mut engine = engine_with_evidence(&[Capability::Egress]);
        assert!(engine.strict(&policy_scope()).is_some());
        engine.withdraw(&policy_scope());
        assert!(
            engine.strict(&policy_scope()).is_none(),
            "a withdrawal revokes at once, and a downgrade leaves no strict handle"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_dispatch_leaves_the_reservation_pending_and_sends_nothing_more() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::Egress]);
        let mut r = DurableProviderRun::new(
            ProviderRun::new(
                MockPolicy::granting(),
                MockProvider::new(vec![Event::ProviderRejected {
                    kind: RejectionKind::QuotaExhausted,
                    detail: "never surfaced".into(),
                }]),
                PLAN,
            ),
            real_journal(&root),
            host_binding(),
        );
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");

        assert_eq!(
            r.execute_durable(&request(), &mut strict, &egress_ask()),
            Outcome::Rejected {
                kind: RejectionKind::QuotaExhausted
            }
        );
        assert_eq!(r.sends(), 1, "it was sent once, and that is the fact kept");
        drop(strict);
        assert_eq!(
            crate::attempt_store::Journal::status(
                &real_journal(&root),
                "1384",
                "a-1",
                KIND_PROVIDER
            ),
            Ok(crate::attempt_store::Stage::Pending),
            "a failure is not a completion and is not cleared: it is adjudicated"
        );
    }

    // ───────────── W4c: the confused deputy (authority for A, work for B) ────

    /// A grant that also allows a read, so a *read* permit can be minted and
    /// offered in place of an egress one.
    fn grant_with_read() -> Grant {
        let mut g = grant_for_egress();
        g.read_roots = ["/work/attempt-a-1".to_string()].into_iter().collect();
        g
    }

    #[cfg(unix)]
    #[test]
    fn authority_for_one_attempt_does_not_dispatch_another() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::Egress]);
        // The provider-side policy grants whatever is asked, so the refusal
        // cannot come from the in-memory C08 check: this test is about the
        // *authority* being for another attempt than the work.
        let mut r = DurableProviderRun::new(
            ProviderRun::new(AnyRequestPolicy, EchoProvider, PLAN),
            real_journal(&root),
            host_binding(),
        );
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");

        // The ask is valid and for this scope. The *request* is somebody
        // else's attempt.
        let other = Request {
            attempt: AttemptId {
                task: "1384".into(),
                attempt: "a-2".into(),
            },
            ..request()
        };
        let outcome = r.execute_durable(&other, &mut strict, &egress_ask());
        assert!(
            matches!(outcome, Outcome::NotPermitted { .. }),
            "a permit for a-1 is not authority over a-2: {outcome:?}"
        );
        assert_eq!(r.sends(), 0);
        drop(strict);
        assert_eq!(
            crate::attempt_store::Journal::status(
                &real_journal(&root),
                "1384",
                "a-2",
                KIND_PROVIDER
            ),
            Ok(crate::attempt_store::Stage::Absent),
            "and no gate was reserved for the attempt it was not authorised for"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_read_permit_does_not_mint_an_egress() {
        let root = journal_root();
        let mut engine =
            engine_with_evidence_granting(&[Capability::FilesystemRead], grant_with_read());
        let mut r = durable_real(&root);
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");

        // A genuinely permitted *read*, offered as the authority for a send.
        let read_ask = crate::policy::Request {
            action: Action::Read {
                path: "/work/attempt-a-1/notes".into(),
            },
            change: None,
            ..egress_ask()
        };
        let outcome = r.execute_durable(&request(), &mut strict, &read_ask);
        assert!(
            matches!(outcome, Outcome::NotPermitted { .. }),
            "reading is not sending: {outcome:?}"
        );
        assert_eq!(r.sends(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_host_other_than_the_bound_one_is_refused_even_when_granted() {
        let root = journal_root();
        let mut engine = engine_consenting(
            &[Capability::Egress],
            grant_two_hosts(),
            &[TARGET, OTHER_HOST],
        );
        let mut r = durable_real(&root);
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");

        // Both hosts are in the grant and the capability is confined, so the
        // engine permits it. The binding says this provider talks to one host.
        let elsewhere = crate::policy::Request {
            action: Action::Egress {
                host: OTHER_HOST.into(),
            },
            ..egress_ask()
        };
        let outcome = r.execute_durable(&request(), &mut strict, &elsewhere);
        assert!(
            matches!(outcome, Outcome::NotPermitted { .. }),
            "the provider's host is bound at bootstrap, not chosen per call: {outcome:?}"
        );
        assert_eq!(r.sends(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_provider_other_than_the_bound_one_is_refused() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::Egress]);
        // Again: the in-memory grant follows the request, so only a binding
        // can refuse this.
        let mut r = DurableProviderRun::new(
            ProviderRun::new(AnyRequestPolicy, EchoProvider, PLAN),
            real_journal(&root),
            host_binding(),
        );
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");

        let other_provider = Request {
            provider: ProviderId("another-dummy".into()),
            ..request()
        };
        let outcome = r.execute_durable(&other_provider, &mut strict, &egress_ask());
        assert!(
            matches!(outcome, Outcome::NotPermitted { .. }),
            "this host is bound to one provider: {outcome:?}"
        );
        assert_eq!(r.sends(), 0);
    }
}

// ===========================================================================
// Tests for the advisory JSON route. Dummy evidence only: no provider, no
// credential, no session, no network, no process.
// ===========================================================================

#[cfg(test)]
mod route_tests {
    use super::*;

    fn ev(events: Value) -> Value {
        json!({ "task": "T-1", "attempt": "A-1", "provider": "dummy", "events": events })
    }

    fn ack() -> Value {
        json!({ "kind": "ack", "receipt": "R-1" })
    }

    fn terminal() -> Value {
        json!({ "kind": "terminal", "task": "T-1", "attempt": "A-1", "receipt": "R-1" })
    }

    #[test]
    fn a_matching_terminal_under_its_receipt_is_observed() {
        assert_eq!(
            dispatch(&ev(json!([ack(), terminal()]))).unwrap(),
            json!({ "status": "terminal_observed" })
        );
    }

    #[test]
    fn exit_zero_after_an_ack_without_a_terminal_is_no_terminal() {
        let payload = ev(json!([ack(), { "kind": "exit", "code": 0 }]));
        assert_eq!(
            dispatch(&payload).unwrap(),
            json!({ "status": "unknown", "reason": "no_terminal" }),
            "a clean exit is not an answer"
        );
    }
    #[test]
    fn exit_zero_with_no_ack_at_all_is_no_acknowledgement() {
        let payload = ev(json!([{ "kind": "exit", "code": 0 }]));
        assert_eq!(
            dispatch(&payload).unwrap(),
            json!({ "status": "unknown", "reason": "no_acknowledgement" })
        );
    }

    #[test]
    fn a_terminal_under_another_receipt_is_a_receipt_mismatch() {
        let other =
            json!({ "kind": "terminal", "task": "T-1", "attempt": "A-1", "receipt": "R-9" });
        assert_eq!(
            dispatch(&ev(json!([ack(), other]))).unwrap(),
            json!({ "status": "unknown", "reason": "receipt_mismatch" })
        );
    }

    #[test]
    fn a_terminal_naming_another_attempt_is_an_attempt_mismatch() {
        let other =
            json!({ "kind": "terminal", "task": "T-1", "attempt": "A-2", "receipt": "R-1" });
        assert_eq!(
            dispatch(&ev(json!([ack(), other]))).unwrap(),
            json!({ "status": "unknown", "reason": "attempt_mismatch" })
        );
    }

    #[test]
    fn a_structured_rejection_keeps_its_category() {
        for reason in [
            "not_installed",
            "quota_exhausted",
            "timed_out",
            "unparseable",
        ] {
            let payload = ev(json!([{ "kind": "rejected", "reason": reason }]));
            assert_eq!(
                dispatch(&payload).unwrap(),
                json!({ "status": "rejected", "reason": reason })
            );
        }
    }

    #[test]
    fn missing_authentication_is_rejected_not_a_login_attempt() {
        let payload = ev(json!([{ "kind": "rejected", "reason": "not_authenticated" }]));
        assert_eq!(
            dispatch(&payload).unwrap(),
            json!({ "status": "rejected", "reason": "not_authenticated" }),
            "names what to authenticate; claims no grant and starts nothing"
        );
    }
    #[test]
    fn disconnection_after_an_ack_is_not_called_no_terminal() {
        let payload = ev(json!([ack(), { "kind": "disconnected" }]));
        assert_eq!(
            dispatch(&payload).unwrap(),
            json!({ "status": "unknown", "reason": "disconnected_before_terminal" })
        );
    }

    #[test]
    fn malformed_evidence_is_one_static_token_with_no_echo() {
        let bad = [
            json!("a string"),
            json!({ "task": "T-1", "attempt": "A-1", "provider": "dummy" }),
            ev(json!([{ "kind": "ack", "receipt": "R-1", "extra": 1 }])),
            ev(json!([{ "kind": "ack" }])),
            ev(json!([{ "kind": "chunk", "receipt": "R-1", "index": -1 }])),
            ev(json!([{ "kind": "chunk", "receipt": "R-1", "index": 1.5 }])),
            ev(json!([{ "kind": "rejected", "reason": "because" }])),
            ev(json!([{ "kind": "prompt", "text": "secret" }])),
            ev(
                json!([ack(), { "kind": "terminal", "task": "", "attempt": "A-1", "receipt": "R-1" }]),
            ),
            json!({ "task": "T-1", "attempt": "A-1", "provider": "dummy", "events": [], "p": 1 }),
            json!({ "task": "T-1", "attempt": "A-1", "provider": "dummy", "events": {} }),
        ];
        for payload in bad {
            let err = dispatch(&payload).unwrap_err();
            assert_eq!(err, "invalid_provider_evidence", "payload: {payload}");
        }
    }

    #[test]
    fn an_extra_top_level_field_is_refused_even_when_the_events_are_fine() {
        let payload = json!({
            "task": "T-1", "attempt": "A-1", "provider": "dummy",
            "events": [ack(), terminal()], "prompt": "do not send this"
        });
        assert_eq!(dispatch(&payload).unwrap_err(), "invalid_provider_evidence");
    }

    #[test]
    fn chunk_indices_are_judged_by_the_reducer_not_renumbered_here() {
        let c = |i: u64| json!({ "kind": "chunk", "receipt": "R-1", "index": i });
        assert_eq!(
            dispatch(&ev(json!([ack(), c(0), c(1), terminal()]))).unwrap(),
            json!({ "status": "terminal_observed" })
        );
        assert_eq!(
            dispatch(&ev(json!([ack(), c(1), terminal()]))).unwrap(),
            json!({ "status": "unknown", "reason": "chunk_order_broken" }),
            "M10 origin: the first index is 0"
        );
    }
}
