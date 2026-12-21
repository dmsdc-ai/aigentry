//! D02 / D03 / D04 — a synthetic session client.
//!
//! Scope, stated before anything else: this module **creates, writes to, reads
//! and stops only sessions it made itself for one task attempt**. It opens no
//! connection, runs no command, starts no daemon and speaks no protocol: the
//! only way out of it is the private [`Transport`] trait, whose sole
//! implementation in this crate is a dummy used by the tests below. It is not a
//! new public protocol and it is not a Telepty client — the real server is
//! owned by a separate repository (D, preamble) and is never run from here.
//!
//! What it is, then, is the decision layer: which target is *exactly* the one
//! addressed, whether the attempt may act at all, and what an answer that never
//! arrived is allowed to mean. Those decisions are the part that can be wrong
//! in a way no amount of real I/O would reveal, so they are made here, in types,
//! and tested against an observed fake.
//!
//! Fail-closed is the rule throughout. Every refusal is a typed [`Refusal`],
//! never an `Ok` with an empty payload, and every uncertainty is
//! [`Outcome::Unknown`] — never success and never failure. An unknown is never
//! resolved by sending anything a second time (D02-R, D03-R, D04-R).
//!
//! ## Addressing
//!
//! A target is the full tuple — host, machine, session id **and** generation —
//! and all of it must match. A session whose id merely *starts with* the one
//! addressed is a different session (D03-B), a matching id on another machine
//! is a different session, and a matching id at another generation is a
//! different session (D03-X). None of them is ever written to.
//!
//! ## What is protected from this client
//!
//! The controller's own session, any ancestor of it, a session belonging to a
//! user's existing work, and anything this client did not create for *this*
//! task attempt. Those are refused for every write, stop and detach — the
//! client has no "general" path that skips the ownership check (D04).

// Nothing in this crate consumes this module yet, and that is the point: the
// CLI surface is frozen for this task and wiring a session client into it is a
// separate decision (D06 defers the ownership question outright). The tests
// below are the only caller, so every item here is `dead_code` from the
// crate's point of view. Allowed once, here, with that reason recorded, rather
// than by marking items `pub` — which would publish a protocol instead.
#![allow(dead_code)]

use std::collections::BTreeMap;
use std::fmt;

use crate::transport::{CapabilityReport, Consumer};

// ===========================================================================
// Identity
// ===========================================================================

/// Which machine a session lives on. Distinct from the host string a caller
/// typed: two hosts can name one machine, and one host name can be re-pointed
/// at another machine between generations (D01-R, D03-X).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Machine(pub String);

/// The exact address of one session. Every field participates in equality:
/// there is no "close enough" target anywhere in this module.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct SessionTarget {
    pub host: String,
    pub machine: Machine,
    pub session_id: String,
    /// Server generation the id was observed at. A restart changes it, and a
    /// changed generation invalidates every earlier judgement about this id.
    pub generation: u64,
}

impl SessionTarget {
    /// Exact match on the whole tuple — the only comparison this module makes.
    fn is(&self, other: &SessionTarget) -> bool {
        self == other
    }

    /// Same id, same place, different generation: the id survived a restart
    /// but the session behind it did not. Kept separate from `is` so the
    /// refusal can say *which* mismatch it was (D03-X).
    fn same_id_other_generation(&self, other: &SessionTarget) -> bool {
        self.host == other.host
            && self.machine == other.machine
            && self.session_id == other.session_id
            && self.generation != other.generation
    }
}

/// The task attempt on whose behalf this client acts. A different attempt of
/// the same task is a different scope and is re-checked from scratch (C07-B).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttemptRef {
    pub task: String,
    pub attempt: String,
}

// ===========================================================================
// Refusals and outcomes
// ===========================================================================

/// Why an operation was refused. One variant per distinct reason, because a
/// caller that cannot tell "not allowed" from "not sure" will eventually treat
/// one as the other. Nothing here carries caller text, a screen fragment or a
/// receipt secret — a refusal names the reason and the contract, nothing else.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// The capability judgement does not enable this action. Creation count
    /// stays 0 and no request is built (D02-X, C07-X).
    PreflightNotEstablished,
    /// The attempt asking is not the attempt the client was scoped to, or the
    /// scope was withdrawn. Never widened on retry (C07-B, C07-R).
    ScopeLost,
    /// The id requested is already held, and an owned id is never re-used or
    /// overwritten (D02-B).
    IdAlreadyHeld,
    /// The target's id matches only as a prefix of another session's id. The
    /// exact-target rule, which is the whole point of D03-B.
    PrefixOnlyMatch,
    /// Same id, different generation: the session addressed no longer exists
    /// even though the name does (D03-X).
    GenerationMismatch,
    /// Addressed to another machine than the one the session lives on.
    MachineMismatch,
    /// This client did not create this session for this attempt, so it has no
    /// ownership evidence for it (D04-X).
    NotOwned,
    /// A controller, an ancestor, or existing user work. Never a target, for
    /// any operation, with or without ownership evidence (D04 boundary).
    ProtectedSession,
    /// Readiness was not established, so nothing was sent (D03-X).
    ReadinessUnknown,
    /// A stop request that more than one session could satisfy. Ambiguity is
    /// refused rather than resolved by picking one (D04).
    StopAmbiguous,
    /// The cwd or command asked for is outside what the attempt may use.
    CwdNotAllowed,
    /// Evidence offered to settle a submission cannot be told apart from the
    /// text that was delivered, so it proves arrival and not submission.
    EvidenceIndistinguishable,
    /// A current probe did not confirm that the live session is the one
    /// addressed, so its protection state is unknown too (D04 재조회).
    IdentityUnconfirmed,
    /// A second submission while one is still outstanding for the same target.
    /// Submissions to one target are serialized (D03).
    SubmissionInFlight,
    /// A stop was already journaled for this attempt. A second stop cannot be
    /// told apart from the first having worked, so the only move left is
    /// confirmation (D04-R).
    StopInFlight,
    /// The backend answered about this exact id and generation, but the
    /// creation identity it reports is **not** the one this client's creation
    /// receipt carries: the name has been re-issued to a different session
    /// (D04-R). Nothing is sent — the session answering now is someone else's
    /// work, and ending it is the one outcome the stop rule must never have.
    IdentityReissued,
    /// The submission gate is reserved but **no keystroke was ever attempted**
    /// for this target, so there is nothing outstanding to settle
    /// (Wave19Review finding 1). This is what a submit refused *after* its
    /// reservation leaves behind: `Pending` with nothing sent. Settling reads
    /// the screen, and a screen cannot distinguish an echo of our keystroke
    /// from text that was already there — so without a send attempt a sighting
    /// would record a submission that never left this process.
    SubmissionNotSent,
    /// **Host16 (b).** A delivery to this target was sent, its answer was lost,
    /// and the screen has not been read. A second delivery would put the text
    /// on the line twice; the next step is to read, not to re-send (D03-R).
    DeliveryUnresolved,
    /// The screen showed the delivery whose answer was lost: it is done, so
    /// delivering the same text again is refused rather than repeated
    /// (`10-journeys.md:40`, exactly-once receipt).
    DeliveryAlreadyLanded,
}

impl Refusal {
    /// A stable token for a log line. Deliberately not `Display` of free text.
    pub fn code(self) -> &'static str {
        match self {
            Refusal::PreflightNotEstablished => "preflight_not_established",
            Refusal::ScopeLost => "scope_lost",
            Refusal::IdAlreadyHeld => "id_already_held",
            Refusal::PrefixOnlyMatch => "prefix_only_match",
            Refusal::GenerationMismatch => "generation_mismatch",
            Refusal::MachineMismatch => "machine_mismatch",
            Refusal::NotOwned => "not_owned",
            Refusal::ProtectedSession => "protected_session",
            Refusal::ReadinessUnknown => "readiness_unknown",
            Refusal::StopAmbiguous => "stop_ambiguous",
            Refusal::CwdNotAllowed => "cwd_not_allowed",
            Refusal::EvidenceIndistinguishable => "evidence_indistinguishable",
            Refusal::IdentityUnconfirmed => "identity_unconfirmed",
            Refusal::SubmissionInFlight => "submission_in_flight",
            Refusal::StopInFlight => "stop_in_flight",
            Refusal::IdentityReissued => "identity_reissued",
            Refusal::SubmissionNotSent => "submission_not_sent",
            Refusal::DeliveryUnresolved => "delivery_unresolved",
            Refusal::DeliveryAlreadyLanded => "delivery_already_landed",
        }
    }
}

impl fmt::Display for Refusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

/// The three answers any transport call can have. `Unknown` is a first-class
/// result, not an error: the request may have been performed, and the only
/// honest thing to do is to say so and reconcile by *reading* (D02-R, D03-R,
/// D04-R). Collapsing it into either neighbour is the bug these contracts are
/// written against.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome<T> {
    Done(T),
    Refused(Refusal),
    Unknown(Unknown),
}

/// Proof that the pre-send check for **this exact target** answered "nothing
/// refuses this" — the only key to `SessionClient::stop_send`.
///
/// Wave11Review (a) fix 1: the send used to be callable by any crate caller
/// with a bare target, so the one destructive verb could be reached with no
/// probe, no protection check and no ownership check. The field below is
/// private to this module, there is no constructor, and `Clone` is deliberately
/// not derived, so:
///
/// * nothing outside `session_client` can build one — only `stop_precheck`
///   returns it, and only after every refusal that sends nothing has been run;
/// * it is taken by value, so one cleared check buys exactly one send;
/// * a caller cannot keep one and replay it.
///
/// Compile-fail note (measured, since this crate has no trybuild and no
/// dependency may be added): a probe module in `host.rs` containing
/// `let _ = crate::session_client::StopCleared { target };` was compiled and
/// rejected with `error[E0451]: field `target` of struct `StopCleared` is
/// private`, then removed. The log is
/// `out/host11-logs/610-compile-fail-stopcleared.log`. The only expression that
/// type-checks is the value `stop_precheck` returned.
#[derive(Debug)]
pub(crate) struct StopCleared {
    target: SessionTarget,
}

impl StopCleared {
    /// Leg 3 of the stop rule, **derived from this witness** rather than
    /// restated.
    ///
    /// **Wave17Review Fix 2.** The entry used to write
    /// `Fact::ObservedTrue` inline at the `wind_down_permit` call and justify
    /// it in a comment by a `stop_precheck` that had returned `Ok` earlier in
    /// the same function. The claim was true, but true *by literal*: a future
    /// reordering that moved the permit above the precheck would have left the
    /// literal saying "reachable" with nothing having looked.
    ///
    /// Holding the witness is the observation. One cannot be built outside this
    /// module (private field, `E0451`) and only `stop_precheck` returns one,
    /// after every refusal that sends nothing has run — so this method can only
    /// be called where the backend really did answer about this exact target.
    /// There is no `Fact` other than `ObservedTrue` that this value can yield,
    /// and that is the point: the fact and the evidence are now the same
    /// object, and a reordering stops compiling instead of lying.
    pub(crate) fn session_reachable(&self) -> crate::policy::Fact {
        crate::policy::Fact::ObservedTrue
    }

    /// Does this witness name **exactly** this target — host, machine, id and
    /// generation (Host16 (f))?
    ///
    /// The witness is minted only by `stop_precheck`, after a re-query that
    /// `session_check::check_record` agreed about, so a `true` here is a
    /// re-identification taken *after* whatever plan the caller is holding. It
    /// is what discharges the C06 kernel's `ConfirmHostAndGeneration`: before
    /// this, the condition was part of the kernel's answer and enforced by
    /// nobody — `link_allows` dropped the plan (`Ok(_) => None`).
    pub(crate) fn names(&self, target: &SessionTarget) -> bool {
        &self.target == target
    }
}

/// What was in flight when contact was lost. Enough to decide what to *read*,
/// never enough to justify re-sending.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unknown {
    /// A create request was sent and its receipt never arrived (D02-R).
    CreateAck,
    /// A **submit keystroke** was sent and the acknowledgement never arrived
    /// (D03-R).
    ///
    /// The doc here used to read "Text was delivered", and the delivery path
    /// really did answer with this variant — so a lost *delivery* reported the
    /// *submission's* acknowledgement. Found by Host16 (b)'s Red, which
    /// measured `Unresolved { reason: "submit_ack" }` where no keystroke had
    /// been sent at all. The two are different acts with different recoveries,
    /// which is the controller's whole point in this cut, so they now have
    /// different names.
    SubmitAck,
    /// **Text was delivered and the acknowledgement never arrived** (D03-R).
    /// `D.md:47` defines what is sent as "텍스트와 제출 여부", so a text
    /// delivery is a send and has an unknown of its own to preserve.
    DeliverAck,
    /// A stop was sent and its confirmation never arrived (D04-R).
    StopAck,
    /// A screen read did not complete; the screen is simply not observed.
    ScreenRead,
}

/// A delivery that was sent and whose answer was lost, and what a screen read
/// has since said about it (Host16 (b)).
///
/// Three-valued by construction rather than by a boolean: *absent* is nothing
/// outstanding, `Unread` is outstanding and unexamined, `Landed` is outstanding
/// and **observed on the screen**. The not-seen case is not a variant because
/// it removes the entry — there is then nothing to be uncertain about.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PendingDelivery {
    /// Sent, answer lost, screen not yet read. A further delivery is refused.
    Unread { text: String },
    /// Sent, answer lost, and the screen showed it. The delivery is done; a
    /// further delivery of the same text is refused because repeating it would
    /// be the second receipt E2E08 forbids.
    Landed { text: String },
    /// Sent, answer lost, and the screen did **not** show it. A re-send is
    /// allowed — and this variant exists rather than simply forgetting the
    /// entry so that the re-send is *recorded as* a re-send, as the
    /// controller's decision requires, instead of looking like a first
    /// delivery to everything downstream.
    Missing { text: String },
}

// ===========================================================================
// The transport seam
// ===========================================================================

/// How a session was made, as the server reports it. Carried so ownership can
/// be re-established by reading after a lost acknowledgement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionRecord {
    pub target: SessionTarget,
    /// The attempt the creator declared, when the server records one.
    pub created_for: Option<AttemptRef>,
    /// True for a controller, an ancestor, or a user's own existing work.
    pub protected: bool,
    pub ready: Readiness,
}

/// Whether the session can accept input. `Unknown` never becomes yes (D03-X).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Readiness {
    Ready,
    NotReady,
    Unknown,
}

/// A creation receipt. Secretless by construction: there is no token field to
/// store, and ownership is proven by the recorded attempt plus the exact
/// target, both of which are re-readable from a listing (D02 boundary).
/// **Sweep1, answered.** No reader anywhere takes a receipt as an argument:
/// every occurrence in the crate is a return type, a value in `owned`, or a
/// construction at the two gated sites (`:531` after a confirmed create,
/// `:612` behind `check_record`). Nothing is ever *given* one and asked to
/// trust it, and nothing is intended to be. What could be narrowed at no cost
/// has been: the type and its fields are now `pub(crate)` — this module is
/// private, so `pub` here never meant anything wider, and saying `pub(crate)`
/// is what stops it meaning more if the module is ever exported.
///
/// `Clone` **stays**, and not by oversight: both gated inserts keep a copy in
/// `owned` and hand the receipt back (`self.owned.insert(receipt.target.clone(),
/// receipt.clone())`), so removing it was tried and does not compile. It is
/// therefore not a narrowing available at no cost, and it is not done.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CreateReceipt {
    pub(crate) target: SessionTarget,
    pub(crate) attempt: AttemptRef,
    /// **D04-R / Wave17Review (b): the creation's own identity**, as the
    /// backend returned it at create — an epoch, token or cookie that names
    /// *this* creation rather than the id and generation it was given.
    ///
    /// `None` when the backend supplies none, and that is the honest default:
    /// **whether the real terminal service supplies one is not known here.**
    /// This crate's transports are synthetic, so a `Some` in any test is a
    /// dummy value chosen by that test and nothing more.
    ///
    /// Why it exists: an id and a generation are the *backend's* to issue and
    /// to re-issue. Leg 2 of the stop rule answers from this client's own
    /// creation receipt, which is honest but is a past claim, so it cannot tell
    /// two sessions wearing one name apart. This field is the fact the backend
    /// cannot silently re-issue, and `stop_precheck` requires the answer it
    /// gets now to carry the same one.
    pub(crate) creation_identity: Option<String>,
}

/// One bounded look at a screen. `cursor` is whatever the server gave for the
/// next read; this module never invents one and never reads unboundedly.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScreenSlice {
    pub target: SessionTarget,
    pub lines: Vec<String>,
    pub next_cursor: Option<String>,
}

/// A plan for a session this client will make. `command`/`cwd` are what the
/// attempt was approved for; nothing here widens that.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatePlan {
    pub target: SessionTarget,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    /// The attempt the session is created for. The client overwrites this with
    /// its own attempt before sending, so a caller cannot create a session in
    /// another attempt's name.
    pub attempt: AttemptRef,
}

/// The only way this module reaches anything outside itself.
///
/// Private to the crate on purpose: it is a seam, not an API, and widening it
/// to `pub` would turn an internal decision layer into a published protocol,
/// which D06 explicitly defers. Every method is total — a transport reports a
/// lost answer as `Unknown`, and reporting it as an error would force this
/// module to guess which kind of failure it was.
///
/// Creation is deliberately **create-only**: there is no "create or attach"
/// method to call by accident, so an id that is already held can only come back
/// as a conflict (D02-B).
pub(crate) trait Transport {
    /// Create a session with exactly this id, or report the conflict.
    fn create_only(&mut self, plan: &CreatePlan) -> Outcome<CreateReceipt>;

    /// Every session the transport can see for a host. The listing is the
    /// evidence an unknown acknowledgement is reconciled against.
    fn list(&mut self, host: &str) -> Outcome<Vec<SessionRecord>>;

    /// One session's record, addressed exactly.
    fn info(&mut self, target: &SessionTarget) -> Outcome<SessionRecord>;

    /// Deliver text. `submit` false = the no_enter case: the bytes are written
    /// and no submit keystroke follows, so nothing runs by itself.
    fn deliver(&mut self, target: &SessionTarget, text: &str, submit: bool) -> Outcome<()>;

    /// Press submit on text already delivered. Separate from `deliver` so a
    /// no_enter write can never be mistaken for a submission.
    fn submit(&mut self, target: &SessionTarget) -> Outcome<()>;

    /// Read at most `lines` lines, continuing from `cursor` when given.
    fn read_screen(
        &mut self,
        target: &SessionTarget,
        lines: u32,
        cursor: Option<&str>,
    ) -> Outcome<ScreenSlice>;

    /// Stop watching. Must not delete, and this module relies on that: the
    /// contract is "nondeleting", and the test suite pins it (D04-CH).
    fn detach_viewer(&mut self, target: &SessionTarget) -> Outcome<()>;

    /// End a session this client created. The only destructive call there is.
    fn stop_owned(&mut self, target: &SessionTarget) -> Outcome<()>;

    /// The creation identity the backend reports for this target **now**
    /// (D04-R) — the counterpart of [`CreateReceipt::creation_identity`].
    ///
    /// **Optional, and defaulted to `None`**, which is what "an optional port
    /// field" means here: a transport that cannot supply one implements
    /// nothing, and every existing implementor keeps compiling unchanged. A
    /// defaulted method rather than a field on [`SessionRecord`] because the
    /// fact is asked for at exactly one moment — the stop's pre-send check —
    /// and widening the record would have touched 19 construction sites to
    /// carry a value that nothing else reads.
    ///
    /// **What happens when the backend supplies none:** the check cannot run,
    /// and the stop proceeds on the three legs as before. It is not treated as
    /// a mismatch (that would make every honest transport unstoppable) and not
    /// treated as a match (nothing was compared). The re-use hole stays open
    /// for such a backend, by necessity, and saying so is the point — see
    /// `Host14.md`. **Whether the real terminal service supplies one is not
    /// known here**; this crate has only synthetic transports.
    fn creation_identity(&mut self, _target: &SessionTarget) -> Option<String> {
        None
    }
}

// ===========================================================================
// The client
// ===========================================================================

/// What this attempt was approved for. A worker cannot widen its own scope
/// (C07): this is handed in, and `withdrawn` can only ever be set, not cleared.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Scope {
    pub consumer: Consumer,
    pub allowed_cwd: String,
    pub withdrawn: bool,
}

/// Fail-closed client over one attempt's own synthetic sessions.
pub(crate) struct SessionClient<T: Transport> {
    transport: T,
    attempt: AttemptRef,
    scope: Scope,
    /// Preflight verdict, taken once at construction from the D01 report.
    enabled: bool,
    /// Sessions this client created for this attempt, by exact target.
    owned: BTreeMap<SessionTarget, CreateReceipt>,
    /// Targets with a submission whose acknowledgement has not come back.
    in_flight: BTreeMap<SessionTarget, ()>,
    /// Text this client delivered to each target. Kept so that evidence offered
    /// to settle a submission can be checked against what the delivery itself
    /// would already have put on the screen (M5 B1).
    delivered: BTreeMap<SessionTarget, Vec<String>>,
    /// **Host16 (b).** Per target, a delivery that was *sent* and whose answer
    /// never came back, with the text that was sent.
    ///
    /// Written before the transport call, not after a `Done`: the whole failure
    /// is that a delivery which really landed leaves no trace when its
    /// acknowledgement is lost. While an entry stands, a further delivery to
    /// the same target is refused — a blind re-send would put the text on the
    /// line twice and the one gated keystroke would then submit it doubled
    /// (`10-journeys.md:40`, "정확한 대상만 1회 수신").
    ///
    /// Only a screen read resolves it, and the two answers differ: seen means
    /// the delivery is done and is not re-sent; not seen removes the entry and
    /// a re-send is allowed.
    delivery_unresolved: BTreeMap<SessionTarget, PendingDelivery>,
    /// How many deliveries to each target were **re-sends** — a delivery
    /// permitted only because a screen read found the previous one absent.
    /// Counted so that a re-send is recorded as one rather than being
    /// indistinguishable from a first delivery.
    delivery_resends: BTreeMap<SessionTarget, u64>,
    /// Targets whose stop outcome is unknown and not yet reconciled.
    stop_unknown: BTreeMap<SessionTarget, ()>,
    /// Creations this client actually **sent** and whose acknowledgement never
    /// came back, held with the exact plan that was sent.
    ///
    /// Without this there is no record that a create was ever dispatched, and
    /// `reconcile_create` degenerates into adopt-by-claim: it would take any
    /// listed record whose `created_for` names this attempt — a field the host
    /// *reports*, derived from what the creator declared at spawn — so anyone
    /// who can spawn on that host could hand this client a session (D02-B,
    /// Boundaries.md §1). Reconciliation is a recovery step for a dispatch of
    /// our own, and only the plan we sent is the thing being recovered.
    create_sent: BTreeMap<SessionTarget, CreatePlan>,
}
/// Construction and the two gates every operation passes through.
impl<T: Transport> SessionClient<T> {
    /// The preflight verdict is taken **once, here**, from the D01 report, and
    /// a report that does not enable this consumer's path disables everything:
    /// a version string alone is not a capability, and a dead daemon is
    /// "installed, service down", not "probably fine" (D01-B, D02-X, C07-X).
    pub(crate) fn new(
        transport: T,
        attempt: AttemptRef,
        scope: Scope,
        report: &CapabilityReport,
    ) -> Self {
        let enabled = report.enabled_for(scope.consumer);
        Self {
            transport,
            attempt,
            scope,
            enabled,
            owned: BTreeMap::new(),
            in_flight: BTreeMap::new(),
            delivered: BTreeMap::new(),
            delivery_unresolved: BTreeMap::new(),
            delivery_resends: BTreeMap::new(),
            stop_unknown: BTreeMap::new(),
            create_sent: BTreeMap::new(),
        }
    }

    /// The gate for anything that starts new work. Withdrawal is checked first:
    /// once the scope is gone the reason the attempt may not act is that it has
    /// no scope, whatever the daemon can do (C07-R).
    fn gate_new_work(&self) -> Option<Refusal> {
        if self.scope.withdrawn {
            return Some(Refusal::ScopeLost);
        }
        self.gate_preflight()
    }

    /// **Preflight only.** Renamed from `gate_wind_down` (Sweep1): it checks
    /// the preflight flag — whether this consumer's capability report enabled
    /// the verbs at all — and **nothing about the wind-down act**. The policy
    /// permit for a wind-down lives in `host.rs::wind_down_permit` and no path
    /// in this file touches it, so a reader auditing "detach is gated" must not
    /// read this name as a policy gate. The old name said a thing this function
    /// does not do.
    ///
    /// A withdrawn scope stops *new* work and asks for a safe stop of what is
    /// already running (C07-R), so ending a session this client created stays
    /// available here — it is the safe stop, and whether it is *permitted* is
    /// the entry's question, not this one's.
    fn gate_preflight(&self) -> Option<Refusal> {
        if self.enabled {
            None
        } else {
            Some(Refusal::PreflightNotEstablished)
        }
    }
}

/// Target resolution — the exact-target rule, in one place.
impl<T: Transport> SessionClient<T> {
    /// Is `target` one this client created for this attempt, and if not, why?
    ///
    /// Ownership is this client's own receipt, not the server's say-so: a
    /// listing that claims a session was made for this attempt is evidence to
    /// reconcile against (D02-R), never authority to write (D04-X).
    ///
    /// The near-miss cases are distinguished deliberately. A caller that
    /// addressed the right name on the wrong machine, or at a generation that
    /// no longer exists, has made a different mistake from one addressing a
    /// session that was never ours, and silently folding them together is how a
    /// mis-delivery becomes invisible (D03-B, D03-X).
    fn ownership_of(&self, target: &SessionTarget) -> Option<Refusal> {
        if self.owned.contains_key(target) {
            return None;
        }
        for owned in self.owned.keys() {
            if owned.session_id != target.session_id {
                continue;
            }
            if owned.machine != target.machine || owned.host != target.host {
                return Some(Refusal::MachineMismatch);
            }
            if owned.same_id_other_generation(target) {
                return Some(Refusal::GenerationMismatch);
            }
        }
        Some(Refusal::NotOwned)
    }

    /// Everything that must hold before a byte is written to a session: it is
    /// ours, it is not protected, and it is actually ready. Readiness that is
    /// merely unknown is not readiness and nothing is sent (D03-X).
    fn check_writable(&mut self, target: &SessionTarget) -> Option<Refusal> {
        if let Some(r) = self.ownership_of(target) {
            return Some(r);
        }
        match self.transport.info(target) {
            Outcome::Done(record) => {
                // Whose session answered? A probe reply is only evidence about
                // the session it describes, so the record's own target is
                // compared before a single fact is read out of it. Without this
                // the re-used-id trap feeds the write path: a record for the
                // same name at the next generation carries `Ready` and
                // `protected: false`, and those would authorise a write to the
                // session that is no longer there (D03-X, M3 B1). The read path
                // in `confirm_on_screen` already made this check; the writing
                // path is where it actually matters.
                // Protection is answered first, ahead of ownership. A
                // protected session is never a target with or without a
                // receipt, and `check_record` — shared with the route — reports
                // a missing `created_for` before it looks at `protected`, which
                // would tell an operator "not yours" about the one session that
                // is refused on sight. Both refuse and both send nothing; this
                // keeps the louder reason (D04-X, and the existing test that
                // pins it).
                if record.protected {
                    return Some(Refusal::ProtectedSession);
                }
                // One shared question, asked in one order, by the write path,
                // the stop path and the `session-check` route alike: see
                // `crate::session_check::check_record`. It adds what this
                // branch was missing — the record's own `created_for` must
                // still be this attempt. A receipt is a past claim; a session
                // re-created at the same target for a *different* attempt
                // answers `is()` and could be written to on the strength of
                // that old claim. Ownership is revalidated here, every write.
                crate::session_check::check_record(target, &self.attempt, &record, true).err()
            }
            // The session we own cannot be read back: the id may still exist,
            // but not as the session this receipt is for.
            Outcome::Refused(_) | Outcome::Unknown(_) => Some(Refusal::ReadinessUnknown),
        }
    }
}

/// D02 — creation and discovery.
impl<T: Transport> SessionClient<T> {
    /// Create one session with exactly this id, for this attempt.
    ///
    /// Order matters: the preflight and the scope are decided before a request
    /// exists at all, so a refused creation has a creation count of zero rather
    /// than a request that was built and then regretted (D02-X, C07-X).
    /// Private to this module (Host3Review fix 2, second residual).
    ///
    /// The ungated twin of [`DurableSessionClient::create_session_durable`]: it
    /// reaches the transport with no `evaluate`/`consume` behind it, which is
    /// sound only because the durable wrapper calls it last. It became
    /// production-dead when `host.rs` moved to the durable entry, so it now
    /// follows `reconcile_create` into privacy — the only callers are
    /// `send_create`'s wrapper above and this module's own tests.
    fn create_session(&mut self, plan: &CreatePlan) -> Outcome<CreateReceipt> {
        if let Some(r) = self.authorize_create(plan) {
            return Outcome::Refused(r);
        }
        self.send_create(plan)
    }

    /// Every gate a creation must pass before anything is sent. No request
    /// leaves here, and a refusal changes nothing.
    ///
    /// Split out of `create_session` so a durable caller can place its
    /// reservation between the last authority check and the send without
    /// restating a gate. The order is unchanged.
    fn authorize_create(&mut self, plan: &CreatePlan) -> Option<Refusal> {
        if let Some(r) = self.gate_new_work() {
            return Some(r);
        }
        if plan.cwd != self.scope.allowed_cwd {
            return Some(Refusal::CwdNotAllowed);
        }
        if self.owned.contains_key(&plan.target) || self.stop_unknown.contains_key(&plan.target) {
            return Some(Refusal::IdAlreadyHeld);
        }
        None
    }

    /// The create itself, for a plan `authorize_create` has already cleared.
    fn send_create(&mut self, plan: &CreatePlan) -> Outcome<CreateReceipt> {
        // The attempt is this client's own, never the caller's: a plan cannot
        // create a session in another attempt's name.
        let mut sent = plan.clone();
        sent.attempt = self.attempt.clone();

        match self.transport.create_only(&sent) {
            Outcome::Done(receipt) => {
                // The receipt is only ownership if it is a receipt for the
                // session that was asked for, issued to this attempt.
                if !receipt.target.is(&plan.target) || receipt.attempt != self.attempt {
                    return Outcome::Refused(Refusal::NotOwned);
                }
                self.owned.insert(receipt.target.clone(), receipt.clone());
                Outcome::Done(receipt)
            }
            Outcome::Refused(r) => Outcome::Refused(r),
            // The session may exist. It is not owned until that is read back,
            // and it is never created a second time to find out (D02-R).
            //
            // Recorded *as sent*, with the plan: this is the only thing that
            // later entitles `reconcile_create` to adopt anything at all.
            Outcome::Unknown(u) => {
                self.create_sent.insert(plan.target.clone(), sent);
                Outcome::Unknown(u)
            }
        }
    }

    /// Settle a creation whose acknowledgement was lost, by **reading**.
    ///
    /// The listing is the evidence: a record at the exact target that the
    /// server recorded for this attempt is the session this client asked for,
    /// and adopting it costs nothing. If the listing shows the id held for a
    /// different attempt, it is not ours and never becomes ours.
    ///
    /// Only when the listing shows the id is not there at all has the creation
    /// provably not happened — and only then may one be sent, exactly once.
    /// That is the whole of D02-R: no replay before evidence, and the evidence
    /// is a read, not a retry.
    /// Private to this module, and deliberately so (Host2Review fix 2).
    ///
    /// This is the one path that issues `transport.list` *before* its ownership
    /// checks, which is sound here only because the durable wrapper has already
    /// authorised, matched the prior create and read the journal. Leaving it
    /// crate-visible invited exactly the defect B1 was: a caller elsewhere in
    /// the crate reaching an outward read with no authority. The only callers
    /// are `DurableSessionClient::reconcile_create_durable` and this module's
    /// own tests; nothing outside the module can name it.
    fn reconcile_create(&mut self, plan: &CreatePlan) -> Outcome<CreateReceipt> {
        if let Some(r) = self.gate_new_work() {
            return Outcome::Refused(r);
        }
        let listing = match self.transport.list(&plan.target.host) {
            Outcome::Done(l) => l,
            Outcome::Refused(r) => return Outcome::Refused(r),
            Outcome::Unknown(u) => return Outcome::Unknown(u),
        };

        // Only a creation this client actually sent may be reconciled. Nothing
        // recorded means nothing was dispatched, and adopting a listed session
        // on the strength of its reported `created_for` would mint ownership
        // from the server's claim — the one thing this module's own rule
        // forbids (Boundaries.md §1).
        let Some(sent) = self.create_sent.get(&plan.target).cloned() else {
            return Outcome::Refused(Refusal::NotOwned);
        };
        // And only *that* plan. The target alone is not the plan: a same-id
        // session started with another command, another argv or another cwd is
        // a different session wearing the right name, and adopting it as the
        // planned one is how a write lands somewhere it was never approved for.
        let mut asked = plan.clone();
        asked.attempt = self.attempt.clone();
        if asked != sent {
            return Outcome::Refused(Refusal::NotOwned);
        }

        if let Some(record) = listing.iter().find(|s| s.target.is(&plan.target)) {
            // The same shared check as every other caller, readiness aside: a
            // creation can be confirmed before the shell is ready. It re-reads
            // `created_for`, so a record held for another attempt is refused
            // here too — the sent plan is necessary, never sufficient.
            return match crate::session_check::check_record(
                &plan.target,
                &self.attempt,
                record,
                false,
            ) {
                Ok(()) => {
                    // D04-R: a reconciled creation takes the identity the
                    // backend reports for it now. This is the one receipt not
                    // minted at create, so the identity it carries is the
                    // earliest one this client can honestly claim — which is
                    // the right conservative answer: a name re-issued *before*
                    // the reconcile is adopted with the new session's identity
                    // and a later re-issue still refuses.
                    let receipt = CreateReceipt {
                        target: record.target.clone(),
                        attempt: self.attempt.clone(),
                        creation_identity: self.transport.creation_identity(&record.target),
                    };
                    self.create_sent.remove(&plan.target);
                    self.owned.insert(receipt.target.clone(), receipt.clone());
                    Outcome::Done(receipt)
                }
                // Held, but not for us, or not the session we asked for (D02-B).
                Err(Refusal::NotOwned) => Outcome::Refused(Refusal::IdAlreadyHeld),
                Err(other) => Outcome::Refused(other),
            };
        }

        // Same id at another generation means the name is taken by a session
        // that is not the one we asked for; we do not take it over.
        if listing
            .iter()
            .any(|s| s.target.session_id == plan.target.session_id)
        {
            return Outcome::Refused(Refusal::IdAlreadyHeld);
        }

        // Absent from the listing, after a create we know we sent. One listing
        // is a point-in-time read of a host we do not own, and "not there yet"
        // is not "never happened": sending a second create here is the replay
        // D02-R exists to prevent. The unknown stays unknown and is handed back
        // for the caller to adjudicate.
        Outcome::Unknown(Unknown::CreateAck)
    }
}

/// The `kind` a session creation is reserved under (`provider` is the other).
pub(crate) const KIND_CREATE: &str = "create";

/// The durable gate for one attempt's **submission** (D03-R).
///
/// Separate from `KIND_CREATE`: a session's creation and a submission into it
/// are different acts with different evidence, and settling one says nothing
/// about the other.
/// Keyed `(task, attempt, kind)` like every other gate, which sets this cut's
/// limit: **one journaled submission per attempt**. A second submission into
/// the same session under the same attempt has no second gate to take and is
/// refused rather than queued. The store's own `kind` list is the store
/// owner's; the one-line addition is proposed as `out/host5-store.patch`.
pub(crate) const KIND_SUBMIT: &str = "submit";

/// The durable gate for one attempt's **stop** (D04).
///
/// Its own record, separate from `KIND_CREATE` and `KIND_SUBMIT`: settling a
/// create or a submission never settles a stop, and the reverse. Keyed
/// `(task, attempt, kind)` like every other gate, which sets this cut's limit:
/// **one journaled stop per attempt**. The store's `kind` list belongs to the
/// store owner; the one-line addition is proposed as `out/host6-store.patch`.
pub(crate) const KIND_STOP: &str = "stop";

/// Which command a session creation is allowed to run, fixed at bootstrap.
///
/// The confused-deputy fix for the create path (W4c). A `Spawn` permit names a
/// tool; the plan names a command; nothing so far required them to be the same
/// string, so a permit for one binary authorised a session running another.
/// The allowed command is therefore stated by the process that builds the
/// client — never from a plan, never per call — and the match is exact, with no
/// prefix, no basename and no fallback.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ToolBinding {
    command: String,
}

impl ToolBinding {
    /// Bind the one command this client may start. Trusted because the embedder
    /// states it; no plan or payload can reach this constructor.
    pub(crate) fn new(command: &str) -> Self {
        Self {
            command: command.to_string(),
        }
    }

    fn allows(&self, command: &str) -> bool {
        self.command == command
    }
}

/// A session client whose *creation* is gated by a durable reservation.
///
/// The only side-effecting entry point added here, and the only one that can
/// start a session. It wraps rather than replaces `SessionClient`: the
/// preflight, the scope and the id checks all run first, unchanged, and the
/// reservation sits between the last of them and the request itself.
///
/// Not `pub`, and no JSON route reaches it: the advisory `session-check` op
/// reads evidence and cannot construct this type.
pub(crate) struct DurableSessionClient<T: Transport, J: crate::provider::AttemptJournal> {
    client: SessionClient<T>,
    journal: J,
    /// Fixed at construction: see [`ToolBinding`].
    binding: ToolBinding,
}

impl<T: Transport, J: crate::provider::AttemptJournal> DurableSessionClient<T, J> {
    pub(crate) fn new(client: SessionClient<T>, journal: J, binding: ToolBinding) -> Self {
        Self {
            client,
            journal,
            binding,
        }
    }

    /// The wrapped client. Test-only and module-private (Host2Review fix 2).
    ///
    /// It used to be `pub(crate)`, which handed the whole ungated client — every
    /// verb, including `reconcile_create` — to anything in the crate. No
    /// production caller needs it: `host.rs` reaches the durable methods and
    /// nothing else. It survives only so this module's own tests can read the
    /// synthetic transport's call counters.
    #[cfg(test)]
    fn inner_mut(&mut self) -> &mut SessionClient<T> {
        &mut self.client
    }

    /// Create one session, durably reserved, or refuse.
    ///
    /// `Pending` and `Completed` both refuse, and so does any journal *error*:
    /// a status that could not be read is not an absence. Nothing is retried,
    /// nothing uncertain is cleared, and a reservation is never taken for a
    /// plan that failed its authority checks — the journal is asked after them.
    ///
    /// The refusals are deliberately the existing vocabulary. `IdAlreadyHeld`
    /// is what a reservation means: this `(task, attempt)` already holds the
    /// creation, in this process or a previous one. `IdentityUnconfirmed` is
    /// what an unreadable journal means: nothing about this session is known,
    /// so nothing may be started.
    pub(crate) fn create_session_durable(
        &mut self,
        plan: &CreatePlan,
        strict: &mut crate::policy::StrictScope<'_>,
        ask: &crate::policy::Request,
    ) -> Outcome<CreateReceipt> {
        if let Some(r) = self.client.authorize_create(plan) {
            return Outcome::Refused(r);
        }
        // A strict caller answers for one scope only; an `ask` naming another
        // is not this handle's to decide, and the scope is compared rather than
        // trusted from the request.
        if ask.scope != *strict.scope() {
            return Outcome::Refused(Refusal::NotOwned);
        }
        // W4c, the confused deputy — the same four conditions as the provider
        // path, all exact, all before a reservation or a create, none with a
        // fallback: the permit's scope must name this client's own task and
        // attempt; the action must be a `Spawn` and nothing else, so a
        // permitted read or write cannot authorise starting a process; the tool
        // must be the command bound at bootstrap; and the plan must run exactly
        // that command, not a different binary of the same shape.
        if ask.scope.task != self.client.attempt.task
            || ask.scope.attempt != self.client.attempt.attempt
        {
            return Outcome::Refused(Refusal::NotOwned);
        }
        let crate::policy::Action::Spawn { tool } = &ask.action else {
            return Outcome::Refused(Refusal::ScopeLost);
        };
        if !self.binding.allows(tool) || !self.binding.allows(&plan.command) {
            return Outcome::Refused(Refusal::ScopeLost);
        }
        // The real engine decides: capability, target, consent and the scope's
        // currently valid enforceable evidence. Nothing is cached, and nothing
        // is derived from caller input.
        let permit = match strict.evaluate(ask) {
            crate::policy::Decision::Allow(permit) => permit,
            // Asked and unanswered is not permission; a denial is a denial.
            // Neither starts a session, and neither is retried here.
            crate::policy::Decision::AwaitingApproval(_) | crate::policy::Decision::Deny(_) => {
                return Outcome::Refused(Refusal::ScopeLost)
            }
        };
        let (task, attempt) = (
            self.client.attempt.task.clone(),
            self.client.attempt.attempt.clone(),
        );

        match self.journal.status(&task, &attempt, KIND_CREATE) {
            Ok(crate::provider::Stage::Absent) => {}
            // Pending, Completed or Unresolved: every one of them means this
            // attempt already had its creation, and a second one would be a
            // second session nobody asked for. `Unresolved` in particular has
            // already been looked at and could not be determined — the last
            // thing that should be answered by starting another.
            Ok(_) => return Outcome::Refused(Refusal::IdAlreadyHeld),
            Err(_) => return Outcome::Refused(Refusal::IdentityUnconfirmed),
        }
        if self.journal.reserve(&task, &attempt, KIND_CREATE).is_err() {
            return Outcome::Refused(Refusal::IdAlreadyHeld);
        }

        // Spent as late as possible: the last step before the adapter is
        // touched. `consume` re-checks enforceability, so evidence that has
        // expired or been revoked since `evaluate` stops the create here.
        if strict.consume(&permit).is_err() {
            // The reservation stands and no session was started. Adjudicated,
            // never silently released (see W4b.md).
            return Outcome::Refused(Refusal::ScopeLost);
        }

        let outcome = self.client.send_create(plan);

        // Completion is recorded only for a receipt this client accepted as
        // ownership. A lost ack leaves the reservation `Pending`, which is
        // exactly right: the session may exist, and `reconcile_create` is the
        // way to find out — by reading, never by creating again.
        if matches!(outcome, Outcome::Done(_))
            && self.journal.complete(&task, &attempt, KIND_CREATE).is_err()
        {
            return Outcome::Unknown(Unknown::CreateAck);
        }
        outcome
    }

    /// The authority every D03 verb passes: the same order and conditions as a
    /// create, asking for the **delivery** action rather than `Spawn`
    /// (D03 depends on D01, D02 and C08).
    ///
    /// Returns the spent permit's scope identity on success. Nothing here
    /// touches the transport: a refusal from this function means no delivery,
    /// no submission and no screen read happened.
    fn authorise_io(
        &mut self,
        plan_command: &str,
        strict: &mut crate::policy::StrictScope<'_>,
        ask: &crate::policy::Request,
    ) -> Option<Refusal> {
        if ask.scope != *strict.scope() {
            return Some(Refusal::NotOwned);
        }
        if ask.scope.task != self.client.attempt.task
            || ask.scope.attempt != self.client.attempt.attempt
        {
            return Some(Refusal::NotOwned);
        }
        // **Delivery is its own act** (pol4): a D03 verb asks for
        // `Action::Deliver`, never `Spawn`. An ask carrying `Spawn` is an ask
        // to start the tool, which is not authority to type into it, and it is
        // refused here rather than quietly honoured.
        let crate::policy::Action::Deliver { tool } = &ask.action else {
            return Some(Refusal::ScopeLost);
        };
        if !self.binding.allows(tool) || !self.binding.allows(plan_command) {
            return Some(Refusal::ScopeLost);
        }
        let permit = match strict.evaluate(ask) {
            crate::policy::Decision::Allow(permit) => permit,
            crate::policy::Decision::AwaitingApproval(_) | crate::policy::Decision::Deny(_) => {
                return Some(Refusal::ScopeLost)
            }
        };
        // Spent as late as this layer can: `consume` re-checks enforceability,
        // so evidence expired or withdrawn since `evaluate` stops the act here.
        if strict.consume(&permit).is_err() {
            return Some(Refusal::ScopeLost);
        }
        None
    }

    /// The ownership observation for `target`, from the inner client.
    pub(crate) fn observed_ownership(&mut self, target: &SessionTarget) -> Option<bool> {
        self.client.observed_ownership(target)
    }

    /// Is this attempt's stop gate already taken? A **read** of the journal,
    /// consulted before the re-query so that a second stop answers "already
    /// journaled" rather than reporting whatever the first one changed about
    /// the world (the session it ended is, correctly, no longer identifiable).
    pub(crate) fn stop_already_journaled(&self) -> Option<Refusal> {
        let (task, attempt) = (
            self.client.attempt.task.clone(),
            self.client.attempt.attempt.clone(),
        );
        match self.journal.status(&task, &attempt, KIND_STOP) {
            Ok(crate::provider::Stage::Absent) => None,
            Ok(_) => Some(Refusal::StopInFlight),
            Err(_) => Some(Refusal::IdentityUnconfirmed),
        }
    }

    /// Every pre-send check of a stop, run **before** the policy decision and
    /// before any journal row (Wave8Review (a) fix 1 order, kept).
    pub(crate) fn stop_precheck(&mut self, target: &SessionTarget) -> Result<StopCleared, Refusal> {
        self.client.stop_precheck(target)
    }

    /// Does this client still hold the stop receipt for this exact target?
    pub(crate) fn stop_receipt_for(&self, target: &SessionTarget) -> bool {
        self.client.stop_receipt_for(target)
    }

    /// The authority a **wind-down** verb passes (D04): detach, stop and the
    /// confirmation of an earlier stop.
    ///
    /// **Not the authority — one half of it.** Wave15Review (a) fix 2: this
    /// used to say a wind-down is "deliberately not a permit… the policy has no
    /// stop capability to ask for". It has one. Since pol6 the engine owns
    /// `Capability::ProcessStop` and the entry asks for a permit at
    /// `host.rs::wind_down_permit` before this function is ever reached, so
    /// what is checked here is the client's own half and nothing more: scope
    /// identity and the provider binding. What else bounds a wind-down is
    /// ownership — this attempt's own creation receipt for this
    /// exact id and generation, re-queried immediately before anything is sent,
    /// with a protected session refused on sight — plus the scope identity
    /// checked here and the journal's own stop gate.
    ///
    /// The consequence, stated because it is a decision and not an accident:
    /// **a withdrawn or expired approval still lets this attempt stop the
    /// session it created.** An attempt that may no longer work must not lose
    /// the ability to clean up after itself; the alternative leaves orphaned
    /// sessions running precisely when authority was pulled. It never widens
    /// anything: a session this client did not create is still unreachable, and
    /// the controller, an ancestor, a user's own shell and another generation
    /// are not addressable at all.
    fn authorise_wind_down(
        &self,
        scope: &crate::policy::Scope,
        plan_command: &str,
    ) -> Option<Refusal> {
        if scope.task != self.client.attempt.task || scope.attempt != self.client.attempt.attempt {
            return Some(Refusal::NotOwned);
        }
        if !self.binding.allows(plan_command) {
            return Some(Refusal::ScopeLost);
        }
        None
    }

    /// Reconcile a creation whose acknowledgement was lost — authorised, spent
    /// and recorded, exactly like the create it follows up (HostReview B1).
    ///
    /// Reading a listing is an outward act on the allowance's host, and a
    /// successful reconcile mints ownership. Both are the same kind of thing a
    /// create is, so they pass the same gates in the same order, and every one
    /// of them is checked **before** the transport is touched:
    ///
    /// 1. the four confused-deputy conditions (scope, attempt, `Spawn`, bound
    ///    command) — identical to `create_session_durable`;
    /// 2. a creation **this** client actually sent, for this exact target, with
    ///    this exact plan: nothing recorded means nothing to reconcile, and a
    ///    fresh handle has nothing recorded, so a listing can never be adopted;
    /// 3. the journal must say `Pending` — reserved and unconfirmed. `Absent`
    ///    means no create was ever reserved here, `Completed` is already
    ///    settled, `Unresolved` has been adjudicated as undeterminable and is
    ///    not reopened by looking again, and a read error is never absence;
    /// 4. the engine's own `evaluate`, then `consume` as the last step before
    ///    the adapter — so evidence that expired or was revoked since the
    ///    create stops the reconcile here, with no listing made.
    ///
    /// On a confirmed success the gate is closed with `complete`, so a
    /// confirmation outranks the earlier adjudication (C09) and the store stops
    /// diverging from reality. A journal error at that point is reported as
    /// `Unknown(CreateAck)`: the session exists, and this client cannot say the
    /// record is sound.
    pub(crate) fn reconcile_create_durable(
        &mut self,
        plan: &CreatePlan,
        strict: &mut crate::policy::StrictScope<'_>,
        ask: &crate::policy::Request,
    ) -> Outcome<CreateReceipt> {
        if ask.scope != *strict.scope() {
            return Outcome::Refused(Refusal::NotOwned);
        }
        if ask.scope.task != self.client.attempt.task
            || ask.scope.attempt != self.client.attempt.attempt
        {
            return Outcome::Refused(Refusal::NotOwned);
        }
        let crate::policy::Action::Spawn { tool } = &ask.action else {
            return Outcome::Refused(Refusal::ScopeLost);
        };
        if !self.binding.allows(tool) || !self.binding.allows(&plan.command) {
            return Outcome::Refused(Refusal::ScopeLost);
        }

        // The prior create, before any outward read. `reconcile_create` makes
        // the same two checks, but only *after* it has listed; here they decide
        // whether a listing happens at all.
        let Some(sent) = self.client.create_sent.get(&plan.target).cloned() else {
            return Outcome::Refused(Refusal::NotOwned);
        };
        let mut asked = plan.clone();
        asked.attempt = self.client.attempt.clone();
        if asked != sent {
            return Outcome::Refused(Refusal::NotOwned);
        }

        let (task, attempt) = (
            self.client.attempt.task.clone(),
            self.client.attempt.attempt.clone(),
        );
        match self.journal.status(&task, &attempt, KIND_CREATE) {
            Ok(crate::provider::Stage::Pending) => {}
            Ok(crate::provider::Stage::Absent) => return Outcome::Refused(Refusal::NotOwned),
            Ok(_) => return Outcome::Refused(Refusal::IdAlreadyHeld),
            Err(_) => return Outcome::Refused(Refusal::IdentityUnconfirmed),
        }

        let permit = match strict.evaluate(ask) {
            crate::policy::Decision::Allow(permit) => permit,
            crate::policy::Decision::AwaitingApproval(_) | crate::policy::Decision::Deny(_) => {
                return Outcome::Refused(Refusal::ScopeLost)
            }
        };
        if strict.consume(&permit).is_err() {
            return Outcome::Refused(Refusal::ScopeLost);
        }

        let outcome = self.client.reconcile_create(plan);
        if matches!(outcome, Outcome::Done(_))
            && self.journal.complete(&task, &attempt, KIND_CREATE).is_err()
        {
            return Outcome::Unknown(Unknown::CreateAck);
        }
        outcome
    }
}

/// D03 through the durable wrapper: authorised, and for `submit`, journaled.
impl<T: Transport, J: crate::provider::AttemptJournal> DurableSessionClient<T, J> {
    /// The creation identity the inner client's receipt observed. Forwarded so
    /// the entry can derive pol10's birth witness from an observation instead
    /// of choosing a number; see [`SessionClient::observed_creation_identity`].
    pub(crate) fn observed_creation_identity(&self, target: &SessionTarget) -> Option<String> {
        self.client.observed_creation_identity(target)
    }

    /// Forwarded; see [`SessionClient::delivery_resends`].
    pub(crate) fn delivery_resends(&self, target: &SessionTarget) -> u64 {
        self.client.delivery_resends(target)
    }

    /// Deliver text with no submit keystroke, under the same authority a create
    /// needs. Delivery writes bytes onto a screen and nothing runs by itself,
    /// so there is no durable gate here: there is no act to be uncertain about.
    ///
    /// **Wave19Review finding 2 — why this needs no record, from D03's own
    /// text** (`../in/D.md:43-57`), rather than from convenience:
    ///
    /// * 상태와 복구 (`:49`) requires serialization for **제출** — "같은 대상의
    ///   제출은 직렬화한다". It is the *submission* that must be serialized, and
    ///   the journal gate is how that is done. The clause does not name 전달.
    /// * `D03-B` (`:55`): "no_enter는 자동 제출을 일으키지 않는다" — a no_enter
    ///   delivery causes no submission. So repeating one cannot run anything.
    /// * `D03-X` (`:56`): "읽기 실패로 제출을 반복하지 않는다" — the harm the
    ///   gate exists to prevent is a *repeated keystroke*, which is
    ///   indistinguishable from the first having worked. A repeated delivery is
    ///   distinguishable and inert: the text is on the screen either way and
    ///   nothing is executed by it.
    ///
    /// What this does **not** claim: that delivery has no effect. It types, and
    /// that is why it keeps the full authority check above — the same permit, the
    /// same ownership and writability gates, the same `ProcessInput` act. The
    /// claim is narrower and is the one the spec supports: delivery has no
    /// *irreversible* effect for a durable record to make un-repeatable, because
    /// the single irreversible step in D03 is the keystroke and that one is
    /// gated. The two reading wrappers need no record for the simpler reason
    /// that they write nothing at all.
    ///
    /// Pinned by `a_delivery_needs_no_durable_record_and_cannot_submit`.
    pub(crate) fn deliver_no_enter_durable(
        &mut self,
        target: &SessionTarget,
        text: &str,
        strict: &mut crate::policy::StrictScope<'_>,
        ask: &crate::policy::Request,
        plan_command: &str,
    ) -> Outcome<()> {
        if let Some(r) = self.authorise_io(plan_command, strict, ask) {
            return Outcome::Refused(r);
        }
        self.client.deliver_no_enter(target, text)
    }

    /// Submit what was delivered: intent first, effect second, outcome last.
    ///
    /// The journal is reserved **before** the keystroke, so a process that dies
    /// between the two leaves `Pending` — which the next entry reads as "a
    /// submission may have happened", never as "nothing happened" (D03-R). On a
    /// confirmed answer the gate is completed; on a lost answer it is left
    /// `Pending` and the in-flight guard serialises this target.
    pub(crate) fn submit_durable(
        &mut self,
        target: &SessionTarget,
        strict: &mut crate::policy::StrictScope<'_>,
        ask: &crate::policy::Request,
        plan_command: &str,
    ) -> Outcome<()> {
        let (task, attempt) = (
            self.client.attempt.task.clone(),
            self.client.attempt.attempt.clone(),
        );
        match self.journal.status(&task, &attempt, KIND_SUBMIT) {
            Ok(crate::provider::Stage::Absent) => {}
            // Pending, Completed or Unresolved: this attempt already submitted
            // once. A second keystroke is indistinguishable from the first
            // having worked, so it is refused rather than queued (D03-R).
            Ok(_) => return Outcome::Refused(Refusal::SubmissionInFlight),
            // Includes "this store does not know this gate": an unavailable
            // durable gate is never read as permission to submit without one.
            Err(_) => return Outcome::Refused(Refusal::IdentityUnconfirmed),
        }
        // **Host16 (a): reserve *and promise*.** store9's write-ahead record is
        // written before the reservation, so a reservation never exists
        // without the promise, and a later process can therefore read the
        // absence of a departure as proof that nothing left. With plain
        // `reserve` that absence proved nothing.
        if self
            .journal
            .reserve_write_ahead(&task, &attempt, KIND_SUBMIT)
            .is_err()
        {
            return Outcome::Refused(Refusal::SubmissionInFlight);
        }
        // **The reservation comes before the permit is spent** (Wave16Review (b)).
        // It used to be the other way round, and the reservation — `O_EXCL` plus
        // an fsync — is the one step between authority and effect that does real
        // I/O and can block, so evidence that lapsed during it was not noticed
        // and the keystroke went out under it. `consume` re-checks
        // enforceability, so spending the permit *last* is what makes the check
        // and the send adjacent. This is the order `create_session_durable`
        // already uses; nothing new is asked of the engine.
        //
        // When this refuses, the row stays **`Pending`** with the gate taken
        // and **nothing sent**. That is the same state a lost answer leaves, and
        // it is the fail-closed one: this attempt's single submission is spent,
        // so no second keystroke can follow, and the only move left is to read
        // the screen. A `Pending` row that never sent anything is the price of
        // refusing; sending under lapsed evidence was the alternative.
        if let Some(r) = self.authorise_io(plan_command, strict, ask) {
            return Outcome::Refused(r);
        }
        // **After every refusal check and immediately before the IO, and
        // nowhere else.** This is what turns the paragraph above from a price
        // into a distinction: a row that is `Pending` with no departure is
        // provably "reserved, then refused, nothing sent", and one with a
        // departure is "possibly sent" — and a process that was not here can
        // tell them apart.
        if self
            .journal
            .mark_dispatched(&task, &attempt, KIND_SUBMIT)
            .is_err()
        {
            return Outcome::Refused(Refusal::SubmissionInFlight);
        }
        let outcome = self.client.submit(target);
        if matches!(outcome, Outcome::Done(()))
            && self.journal.complete(&task, &attempt, KIND_SUBMIT).is_err()
        {
            return Outcome::Unknown(Unknown::SubmitAck);
        }
        outcome
    }
}

impl<T: Transport, J: crate::provider::AttemptJournal> DurableSessionClient<T, J> {
    /// Read at most `lines` lines and answer one question: was `needle` seen?
    ///
    /// A read is authorised like everything else here, but it writes nothing
    /// and journals nothing: a screen is evidence, and recording what a screen
    /// said would put terminal output in a durable file. An unreadable screen
    /// is never a reason to submit again (D03-X).
    pub(crate) fn confirm_on_screen_durable(
        &mut self,
        target: &SessionTarget,
        lines: u32,
        needle: &str,
        strict: &mut crate::policy::StrictScope<'_>,
        ask: &crate::policy::Request,
        plan_command: &str,
    ) -> Outcome<(bool, Vec<String>)> {
        if let Some(r) = self.authorise_io(plan_command, strict, ask) {
            return Outcome::Refused(r);
        }
        self.client.screen_fragment(target, lines, needle)
    }

    /// Settle an unresolved submission against evidence the submission itself
    /// produced, and only then close the durable gate.
    ///
    /// Order is the same as everywhere: the evidence is read first, the journal
    /// is written last, and absence settles nothing. A journal failure after a
    /// positive sighting is reported as `Unknown`, because the submission did
    /// happen and this client cannot say the record is sound.
    pub(crate) fn settle_submission_durable(
        &mut self,
        target: &SessionTarget,
        marker: &str,
        lines: u32,
        strict: &mut crate::policy::StrictScope<'_>,
        ask: &crate::policy::Request,
        plan_command: &str,
    ) -> Outcome<bool> {
        if let Some(r) = self.authorise_io(plan_command, strict, ask) {
            return Outcome::Refused(r);
        }
        let (task, attempt) = (
            self.client.attempt.task.clone(),
            self.client.attempt.attempt.clone(),
        );
        // Only a submission that is actually open may be settled: `Absent`
        // means none was ever reserved here, and `Completed` is already closed.
        match self.journal.status(&task, &attempt, KIND_SUBMIT) {
            Ok(crate::provider::Stage::Pending) => {}
            Ok(crate::provider::Stage::Absent) => return Outcome::Refused(Refusal::NotOwned),
            Ok(_) => return Outcome::Refused(Refusal::SubmissionInFlight),
            Err(_) => return Outcome::Refused(Refusal::IdentityUnconfirmed),
        }
        // **Wave19Review finding 1: `Pending` is not enough.** A submit refused
        // *after* its reservation leaves exactly this row with nothing sent, and
        // a sighting would then close it — recording a submission that never
        // left this process, because the screen cannot tell an echo of our
        // keystroke from text that was already there (`echoes_delivery` excludes
        // only what *this* client delivered, and a refused submit delivered
        // nothing).
        //
        // So settling additionally requires a **send attempt left unresolved**.
        // That is the state settling was built for; a refusal is not it. The
        // two are deliberately not merged into the journal: the row records
        // that the gate is spent — which must stay true, so no second keystroke
        // can follow — while this records whether anything was ever sent.
        // **Host16 (a): the durable answer to "did anything leave".**
        //
        // `Sent` — a departure is recorded: possibly performed, and settling is
        // exactly what resolves that. `NotSent` — provably nothing left, which
        // is the reserved-then-refused case and must not be settled. `Unknown`
        // — the gate was taken without the promise, by an older record or a
        // journal that does not make it; never read as `NotSent`, so it counts
        // as possibly sent and settling is allowed.
        //
        // The in-process map is still consulted *as well*, so an in-process
        // caller on a journal with no departure records is no worse off than
        // before: either source saying "a send is outstanding" is enough, and
        // neither alone can be forged by a refusal, which records nothing in
        // either place.
        let sent = match self.journal.dispatch(&task, &attempt, KIND_SUBMIT) {
            Ok(crate::attempt_store::Dispatch::Sent)
            | Ok(crate::attempt_store::Dispatch::Unknown) => true,
            Ok(crate::attempt_store::Dispatch::NotSent) => {
                self.client.submission_unresolved(target)
            }
            Err(_) => return Outcome::Refused(Refusal::IdentityUnconfirmed),
        };
        match self.client.settle_submission(target, marker, lines, sent) {
            Outcome::Done(true) => {
                if self.journal.complete(&task, &attempt, KIND_SUBMIT).is_err() {
                    return Outcome::Unknown(Unknown::SubmitAck);
                }
                Outcome::Done(true)
            }
            other => other,
        }
    }
}

// ---------------------------------------------------------------------------
// Wave17Review Fix 3 — the unwitnessed crate-visible paths, closed.
//
// The finding: `deliver_no_enter`, `submit`, `screen_fragment`, `detach` and
// `confirm_stop` were all `pub(crate)` and reached `self.transport` behind
// client-level gates only (preflight, ownership, writability) with **no engine
// permit**, which lives in the durable wrappers — exactly `stop_by_id`'s shape.
//
// **They are now private**, and that is a deliberate departure from the
// instruction to mint a `StopCleared`-style witness for each. Measured reason:
// every caller of all five is already inside this module — the five durable
// wrappers, `confirm_on_screen`'s use of `screen_fragment`, and the module's
// own tests — so privatising them compiled with **no call-site change at all**
// (`host14b-logs/880-item4-private.log`), which is itself the proof that no
// out-of-module path existed. Against that, a witness whose constructor is also
// in-module would add nothing: anything able to call the act could mint one.
//
// The stop is genuinely different and keeps its witness: `stop_precheck` and
// `stop_send` are two *separately* crate-visible steps that `host.rs` calls one
// after the other, so `StopCleared` is what binds the second to the first.
// There is no such split here — each act is one call behind one wrapper.
//
// Compile-fail note, recorded the same way pol9 recorded `Ledger::assign`: a
// probe in `host.rs` containing `let _ = c.detach(t);` was compiled and
// rejected with `error[E0624]: method `detach` is private`, then removed. The
// log is `host14b-logs/881-compile-fail-item4-detach.log`.
//
// If the owner wants the witnesses regardless, say so: it is ~36 in-module test
// call sites and this note is the only thing that changes in the argument.
// ---------------------------------------------------------------------------

/// D03 — delivery and screen reading, kept apart on purpose.
impl<T: Transport> SessionClient<T> {
    /// Write text with **no** submit keystroke (`no_enter`).
    ///
    /// Delivery and submission are two operations here because they are two
    /// operations in the protocol, and conflating them is how text intended for
    /// review gets executed. Nothing in this method can submit: it passes
    /// `submit: false` and there is no flag a caller could set to change that.
    fn deliver_no_enter(&mut self, target: &SessionTarget, text: &str) -> Outcome<()> {
        if let Some(r) = self.gate_new_work() {
            return Outcome::Refused(r);
        }
        if let Some(r) = self.check_writable(target) {
            return Outcome::Refused(r);
        }
        // **Host16 (b): the unresolved delivery is checked before anything is
        // sent.** Wave23Review (iii) measured the hole this closes — the old
        // code recorded only on `Done`, so after a lost answer a second
        // `deliver` passed every gate and fired the transport again.
        match self.delivery_unresolved.get(target) {
            Some(PendingDelivery::Unread { .. }) => {
                return Outcome::Refused(Refusal::DeliveryUnresolved)
            }
            Some(PendingDelivery::Landed { text: landed }) if landed == text => {
                return Outcome::Refused(Refusal::DeliveryAlreadyLanded)
            }
            // A *different* text after one was observed to land is ordinary new
            // work: the uncertainty that was being held is gone.
            Some(PendingDelivery::Landed { .. }) | None => {}
            // The screen did not show it: a re-send is allowed. It is counted
            // as a re-send before the transport is touched, so the record
            // exists whatever the second answer turns out to be.
            Some(PendingDelivery::Missing { .. }) => {
                *self.delivery_resends.entry(target.clone()).or_insert(0) += 1;
                self.delivery_unresolved.remove(target);
            }
        }

        let sent = self.transport.deliver(target, text, false);
        match sent {
            // Recorded on `Unknown` as well as on `Done`. On `Unknown` the text
            // may well be on the screen, and leaving it unrecorded was the
            // fail-open half of the same finding: its own echo could later
            // settle a submission (`echoes_delivery`).
            Outcome::Done(()) | Outcome::Unknown(_) => {
                self.delivered
                    .entry(target.clone())
                    .or_default()
                    .push(text.to_string());
            }
            Outcome::Refused(_) => {}
        }
        if let Outcome::Unknown(_) = sent {
            self.delivery_unresolved.insert(
                target.clone(),
                PendingDelivery::Unread {
                    text: text.to_string(),
                },
            );
        }
        sent
    }

    /// What a screen read says about a delivery whose answer was lost.
    ///
    /// Called from the read path, with the marker the caller asked about and
    /// whether it was seen. Seen promotes the entry to `Landed` — the delivery
    /// is done and must not be re-sent. Not seen removes it: nothing was
    /// observed on the screen, so a re-send is allowed and the next delivery is
    /// an ordinary one.
    ///
    /// The marker has to be the delivered text itself, or contain it: a read
    /// for some unrelated marker says nothing about this delivery either way,
    /// so it leaves the entry exactly as it was.
    fn resolve_delivery_by_screen(&mut self, target: &SessionTarget, marker: &str, seen: bool) {
        let Some(PendingDelivery::Unread { text }) = self.delivery_unresolved.get(target).cloned()
        else {
            return;
        };
        if !(marker == text || marker.contains(&text) || text.contains(marker)) {
            return;
        }
        let resolved = if seen {
            PendingDelivery::Landed { text }
        } else {
            PendingDelivery::Missing { text }
        };
        self.delivery_unresolved.insert(target.clone(), resolved);
    }

    /// Submit what was delivered. Serialized per target: while one submission's
    /// outcome is unresolved, a second is refused rather than queued, because a
    /// repeat is indistinguishable from the first one having worked (D03-R).
    fn submit(&mut self, target: &SessionTarget) -> Outcome<()> {
        if let Some(r) = self.gate_new_work() {
            return Outcome::Refused(r);
        }
        if self.in_flight.contains_key(target) {
            return Outcome::Refused(Refusal::SubmissionInFlight);
        }
        if let Some(r) = self.check_writable(target) {
            return Outcome::Refused(r);
        }
        match self.transport.submit(target) {
            Outcome::Done(()) => Outcome::Done(()),
            Outcome::Refused(r) => Outcome::Refused(r),
            Outcome::Unknown(u) => {
                // Held open deliberately: the next step is to read the screen,
                // not to press submit again.
                self.in_flight.insert(target.clone(), ());
                Outcome::Unknown(u)
            }
        }
    }

    /// Whether a keystroke was **actually attempted** for this target and its
    /// answer never came back — the only state settling exists to resolve
    /// (Wave19Review finding 1).
    ///
    /// `in_flight` is written at exactly one place, the `Unknown` arm directly
    /// above, so it means "sent, answer lost" and nothing else: a refusal never
    /// reaches the transport and never records one, and a `Done` submission is
    /// settled already. That makes this the honest counterpart to the journal's
    /// `Pending`, which cannot by itself tell a lost answer from a refusal.
    /// The creation identity this client's **own receipt** carries for
    /// `target`, as the transport reported it at creation (D04-R).
    ///
    /// **Wave23Review, group 2: "the witness is caller-chosen".** pol10's
    /// `CreationWitness::new` rejects 0 and nothing else, and neither
    /// `policy.rs` nor the owner's request says where the number comes from, so
    /// the same caller that declares it re-states it — a self-consistency check
    /// rather than evidence of having observed a creation. This is the
    /// derivation the review asked for: the entry does not pick a number, it
    /// reads the one fact about the creation that the transport *observed*.
    ///
    /// It is `None` when the backend supplies no creation identity, and the
    /// entry then declares no witness at all rather than inventing one — which
    /// leaves exactly the hole `Transport::creation_identity` already states.
    pub(crate) fn observed_creation_identity(&self, target: &SessionTarget) -> Option<String> {
        self.owned
            .get(target)
            .and_then(|receipt| receipt.creation_identity.clone())
    }

    /// How many deliveries to this target were re-sends (Host16 (b)). A
    /// re-send is a delivery that only a not-seen screen read permitted; this
    /// is the record the controller's decision asks for, and it is read-only.
    pub(crate) fn delivery_resends(&self, target: &SessionTarget) -> u64 {
        self.delivery_resends.get(target).copied().unwrap_or(0)
    }

    pub(crate) fn submission_unresolved(&self, target: &SessionTarget) -> bool {
        self.in_flight.contains_key(target)
    }

    /// Look for `needle` in at most `lines` lines of the session's screen.
    ///
    /// Read-only and bounded: the line count is the caller's cap and no cursor
    /// is invented to read further, so this consumes the minimum screen needed
    /// to answer one question. It returns whether the marker was *seen* — an
    /// echo is an echo, and whether the work itself finished is not a question
    /// a screen string answers (D03-CH, and C09 owns completion).
    ///
    /// Nothing here submits anything and nothing here settles anything: this is
    /// a read. A screen that cannot be read is not a reason to send again — the
    /// caller gets `false` or `Unknown`, and the submission path above is left
    /// exactly as it was (D03-X). Settling an unresolved submission is a
    /// separate, explicit act; see `settle_submission`.
    pub(crate) fn confirm_on_screen(
        &mut self,
        target: &SessionTarget,
        lines: u32,
        needle: &str,
    ) -> Outcome<bool> {
        if let Some(r) = self.gate_preflight() {
            return Outcome::Refused(r);
        }
        if let Some(r) = self.ownership_of(target) {
            return Outcome::Refused(r);
        }
        match self.screen_fragment(target, lines, needle) {
            Outcome::Done((seen, _lines)) => Outcome::Done(seen),
            Outcome::Refused(r) => Outcome::Refused(r),
            Outcome::Unknown(u) => Outcome::Unknown(u),
        }
    }

    /// The same bounded read, returning the lines it actually read alongside
    /// the answer.
    ///
    /// Same checks, same single read, no retention: the lines are handed to the
    /// caller and kept nowhere. `confirm_on_screen` is this with the lines
    /// dropped, so the two cannot diverge.
    fn screen_fragment(
        &mut self,
        target: &SessionTarget,
        lines: u32,
        needle: &str,
    ) -> Outcome<(bool, Vec<String>)> {
        if let Some(r) = self.gate_preflight() {
            return Outcome::Refused(r);
        }
        if let Some(r) = self.ownership_of(target) {
            return Outcome::Refused(r);
        }
        match self.transport.read_screen(target, lines, None) {
            Outcome::Done(slice) => {
                if !slice.target.is(target) {
                    // A screen that came back for another session answers
                    // nothing about this one.
                    return Outcome::Refused(Refusal::NotOwned);
                }
                let seen = slice.lines.iter().any(|l| l.contains(needle));
                // **Host16 (b).** One read, and it is what resolves a delivery
                // whose answer was lost: seen means the delivery is done, not
                // seen means nothing landed and a re-send is allowed. Hooked
                // here, in the single place a screen is actually read, so the
                // plain read and the settling read cannot disagree about it.
                self.resolve_delivery_by_screen(target, needle, seen);
                Outcome::Done((seen, slice.lines))
            }
            Outcome::Refused(r) => Outcome::Refused(r),
            Outcome::Unknown(u) => Outcome::Unknown(u),
        }
    }
    /// Settle an unresolved submission against evidence the *submission* —
    /// not the delivery — produced.
    ///
    /// `deliver_no_enter` writes the caller's text onto the screen, so finding
    /// that text there proves it arrived and says nothing about whether the
    /// submit keystroke did. Settling on it would settle a submission with
    /// evidence of a delivery (M5 B1), which is exactly what this module says a
    /// screen string cannot answer. So `marker` must be something the command
    /// alone produces — a prompt change, its output — and because this client
    /// knows what it delivered, a marker the delivery would already explain is
    /// refused outright rather than quietly answered `false`.
    ///
    /// Settling is also an explicit act, not a side effect of a read: the
    /// caller states what it is treating as evidence and that claim is checked.
    /// Only a positive sighting clears the submission; absence is not evidence
    /// against it, so the unknown stands. Nothing is cleared by elapsed time or
    /// a retry count, and nothing is re-sent here.
    ///
    /// **Wave23Review (i).** Private, and carrying its own send-attempt gate.
    /// Both halves of that: the check below used to sit in
    /// `settle_submission_durable` *around* this call, so any other in-crate
    /// caller settled with no such check at all; and `pub(crate)` was what made
    /// such a caller possible. Neither is true now.
    fn settle_submission(
        &mut self,
        target: &SessionTarget,
        marker: &str,
        lines: u32,
        sent: bool,
    ) -> Outcome<bool> {
        if let Some(r) = self.gate_preflight() {
            return Outcome::Refused(r);
        }
        if let Some(r) = self.ownership_of(target) {
            return Outcome::Refused(r);
        }
        // **Wave19Review finding 1, moved in (Wave23Review (i)).** A submit
        // refused *after* its reservation leaves a `Pending` row with nothing
        // sent, and a sighting would then close it — recording a submission
        // that never left. Settling requires a send attempt left unresolved; a
        // refusal is not one.
        //
        // `sent` is that fact, and it is a **parameter** rather than a read of
        // `in_flight` (Host16 (a)). `in_flight` is process memory, and the
        // engine is one process per request: on the op surface the settle half
        // always began with an empty map, so it answered `submission_not_sent`
        // for a keystroke that really was sent and whose answer was lost. The
        // durable caller passes the journal's own departure record; an
        // in-process caller passes `submission_unresolved`. The gate stays
        // inside this function either way.
        if !sent {
            return Outcome::Refused(Refusal::SubmissionNotSent);
        }
        if marker.is_empty() || self.echoes_delivery(target, marker) {
            return Outcome::Refused(Refusal::EvidenceIndistinguishable);
        }
        match self.confirm_on_screen(target, lines, marker) {
            Outcome::Done(true) => {
                self.in_flight.remove(target);
                Outcome::Done(true)
            }
            other => other,
        }
    }

    /// Would the delivery alone already account for this marker? Either
    /// direction counts: a marker contained in the delivered text, and a marker
    /// that contains it, are both explained without any submission.
    fn echoes_delivery(&self, target: &SessionTarget, marker: &str) -> bool {
        self.delivered.get(target).is_some_and(|texts| {
            texts
                .iter()
                .any(|t| t.contains(marker) || marker.contains(t.as_str()))
        })
    }
}

/// D04 — detach and stop, which are not the same thing.
impl<T: Transport> SessionClient<T> {
    /// Stop watching a session. Deletes nothing, by contract and by call: the
    /// transport's `detach_viewer` is the nondeleting path and the destructive
    /// one is never reached from here. Ownership survives a detach, so the
    /// session can be re-read later (D04-CH).
    fn detach(&mut self, target: &SessionTarget) -> Outcome<()> {
        if let Some(r) = self.gate_preflight() {
            return Outcome::Refused(r);
        }
        if let Some(r) = self.ownership_of(target) {
            return Outcome::Refused(r);
        }
        self.transport.detach_viewer(target)
    }

    /// End a session this client created for this attempt.
    ///
    /// (See [`StopCleared`] for why the send below cannot be reached any other
    /// way.)
    ///
    /// Protection is checked before ownership, because the answer for a
    /// controller, an ancestor or a user's own shell must be "that is not a
    /// thing I may end" regardless of what evidence is held about it. There is
    /// no general stop path to fall back on: a session without this client's
    /// own receipt is simply not stopped (D04-X).
    pub(crate) fn stop(&mut self, target: &SessionTarget) -> Outcome<()> {
        // The one place the checks and the send are joined: `stop_precheck`
        // runs every refusal that sends nothing and hands back the witness the
        // send needs. The checks used to be inlined here as well — the same
        // gate, re-query, protection, shared record check and ownership, in the
        // same order — and duplicating them was the second way to reach the
        // send. There is now one.
        match self.stop_precheck(target) {
            Err(r) => Outcome::Refused(r),
            Ok(cleared) => self.stop_send(cleared),
        }
    }

    /// Every check a stop can refuse on **without sending anything**, run on
    /// its own so a caller can take a durable gate between the checks and the
    /// send (Wave8Review (a) fix 1).
    ///
    /// `Some(refusal)` means nothing was sent and nothing may be recorded:
    /// burning the attempt's one stop gate on a refusal leaves the session
    /// unstoppable forever. `None` means the next thing that happens is the
    /// stop itself.
    pub(crate) fn stop_precheck(&mut self, target: &SessionTarget) -> Result<StopCleared, Refusal> {
        if let Some(r) = self.gate_preflight() {
            return Err(r);
        }
        match self.transport.info(target) {
            Outcome::Done(record) => {
                if record.protected {
                    return Err(Refusal::ProtectedSession);
                }
                crate::session_check::check_record(target, &self.attempt, &record, false)?;
            }
            Outcome::Refused(_) | Outcome::Unknown(_) => return Err(Refusal::IdentityUnconfirmed),
        }
        if let Some(r) = self.ownership_of(target) {
            return Err(r);
        }
        // **D04-R, the stop rule's weak leg.** Ownership above answered from
        // this client's own receipt for this exact id and generation — honest,
        // and a past claim. If the backend re-issued the name to a new session
        // it answers leg 3 about *that* session, so all three legs hold and the
        // stop ends someone else's work. The creation identity is the one fact
        // the backend cannot silently re-issue, so it is compared here, before
        // the witness is minted and therefore before anything can be sent.
        //
        // Only a genuine disagreement refuses. Either side absent means the
        // comparison did not happen: see `Transport::creation_identity` for why
        // that is neither a match nor a mismatch.
        if let (Some(receipt), Some(now)) = (
            self.owned
                .get(target)
                .and_then(|r| r.creation_identity.clone()),
            self.transport.creation_identity(target),
        ) {
            if receipt != now {
                return Err(Refusal::IdentityReissued);
            }
        }
        Ok(StopCleared {
            target: target.clone(),
        })
    }

    /// The send itself. It checks nothing — and **cannot be called without the
    /// result of the check**: the only way to name a target here is a
    /// [`StopCleared`] witness, whose fields are private to this module and
    /// which only `stop_precheck` returns (Wave11Review (a) fix 1). The witness
    /// is consumed by value, so one cleared check authorises one send.
    ///
    /// A lost acknowledgement records the stop receipt, which is the only thing
    /// `confirm_stop` will settle against.
    pub(crate) fn stop_send(&mut self, cleared: StopCleared) -> Outcome<()> {
        let target = &cleared.target;
        match self.transport.stop_owned(target) {
            Outcome::Done(()) => {
                self.owned.remove(target);
                self.in_flight.remove(target);
                Outcome::Done(())
            }
            Outcome::Refused(r) => Outcome::Refused(r),
            Outcome::Unknown(u) => {
                self.stop_unknown.insert(target.clone(), ());
                Outcome::Unknown(u)
            }
        }
    }

    /// Stop the session named by `id` — but only if `id` names exactly one.
    ///
    /// **What reaches the send from here** (Wave11Review (a) fix 1): nothing
    /// directly. This resolves an id to one exact target and then calls
    /// [`SessionClient::stop`], which runs the pre-send check and is the only
    /// producer of the witness `stop_send` requires — so this path cannot send
    /// without the check either. It is `pub(crate)`, and the only callers in
    /// the crate today are this module's own unit tests: the trusted entry
    /// addresses `own_target()` and never resolves an id.
    ///
    /// Two generations of one id, or an id that is merely a prefix of a real
    /// one, both end here as refusals. Picking "the obvious one" is precisely
    /// the mis-delivery these contracts exist to prevent, so ambiguity is
    /// returned to the caller instead of resolved (D03-B, D04).
    /// **Compiled for tests only** (Sweep1, chosen). The two options were to
    /// make it require the wind-down permit or to stop compiling it into the
    /// product. The permit is the *entry's*: it is minted and spent in
    /// `host.rs::wind_down_permit`, against an engine this module deliberately
    /// does not hold — giving this function a permit requirement would mean
    /// giving `SessionClient` an engine, which is the layering the entry exists
    /// to keep. Its only callers are this module's own tests, and the trusted
    /// entry addresses `own_target()` and never resolves an id, so nothing in
    /// the product loses anything. A product caller that wants it must add it
    /// back through the entry, where the permit is.
    ///
    /// Recorded run: a `#[cfg(not(test))]` probe in `host.rs` calling
    /// `c.stop_by_id("h", "id")` was compiled and rejected with
    /// `error[E0599]: no method named `stop_by_id` found for mutable reference
    /// `&mut SessionClient<T>``, then removed —
    /// `out/host12-logs/703-compile-fail-stop-by-id.log`.
    #[cfg(test)]
    pub(crate) fn stop_by_id(&mut self, host: &str, id: &str) -> Outcome<()> {
        if let Some(r) = self.gate_preflight() {
            return Outcome::Refused(r);
        }
        let listing = match self.transport.list(host) {
            Outcome::Done(l) => l,
            Outcome::Refused(r) => return Outcome::Refused(r),
            Outcome::Unknown(u) => return Outcome::Unknown(u),
        };
        let exact: Vec<SessionTarget> = listing
            .iter()
            .filter(|s| s.target.session_id == id)
            .map(|s| s.target.clone())
            .collect();
        match exact.len() {
            1 => self.stop(&exact[0]),
            0 => {
                if listing.iter().any(|s| s.target.session_id.starts_with(id)) {
                    Outcome::Refused(Refusal::PrefixOnlyMatch)
                } else {
                    Outcome::Refused(Refusal::NotOwned)
                }
            }
            _ => Outcome::Refused(Refusal::StopAmbiguous),
        }
    }

    /// Settle a stop whose confirmation was lost, against the exact receipt it
    /// was issued for.
    ///
    /// An id that has been re-used is the trap here: a new session wearing the
    /// old name is *not* evidence that the old one survived, and it is not to
    /// be stopped to tidy up. Because the comparison is the full target —
    /// generation included — a re-used id simply does not match, the old stop
    /// is confirmed, and the new session is left entirely alone (D04-R).
    fn confirm_stop(&mut self, target: &SessionTarget) -> Outcome<bool> {
        if let Some(r) = self.gate_preflight() {
            return Outcome::Refused(r);
        }
        let listing = match self.transport.list(&target.host) {
            Outcome::Done(l) => l,
            Outcome::Refused(r) => return Outcome::Refused(r),
            Outcome::Unknown(u) => return Outcome::Unknown(u),
        };
        // Absence is not a receipt. Without this client's own stop receipt for
        // this exact target there is nothing of ours to confirm, and a session
        // that merely is not listed — never created here, or created and
        // stopped by someone else — is not reported as stopped (D04-B).
        if !self.stop_unknown.contains_key(target) {
            return Outcome::Refused(Refusal::NotOwned);
        }
        let still_there = listing.iter().any(|s| s.target.is(target));
        if !still_there {
            self.stop_unknown.remove(target);
            self.owned.remove(target);
        }
        Outcome::Done(!still_there)
    }

    /// Does this client hold its own creation receipt for this exact target —
    /// same id *and* generation — and is the wind-down gate otherwise open?
    ///
    /// This is the ownership **observation** the entry hands to pol6. It is a
    /// three-way answer on purpose: `None` is "nothing was looked at", which the
    /// engine refuses as unobserved rather than as a negative.
    pub(crate) fn observed_ownership(&mut self, target: &SessionTarget) -> Option<bool> {
        if self.gate_preflight().is_some() {
            // The client is not in a state where it can say anything about this
            // session. Nothing was observed.
            return None;
        }
        Some(self.ownership_of(target).is_none())
    }

    /// Does this client hold an unsettled **stop receipt** for this exact
    /// target — a stop it sent whose answer never came back?
    ///
    /// The full target is the key, generation included, so an id re-used by a
    /// new session does not match and cannot be confirmed as the old stop
    /// (D04-R).
    pub(crate) fn stop_receipt_for(&self, target: &SessionTarget) -> bool {
        self.stop_unknown.contains_key(target)
    }

    /// Does this client hold its own creation receipt for this exact target?
    pub(crate) fn owns(&self, target: &SessionTarget) -> bool {
        self.owned.contains_key(target)
    }
}

/// D04 through the durable wrapper: detach journals nothing, stop journals.
impl<T: Transport, J: crate::provider::AttemptJournal> DurableSessionClient<T, J> {
    /// Stop watching this session. Authorised like every other verb, and
    /// deliberately **not** journaled: a detach deletes nothing, so there is no
    /// act to be uncertain about afterwards. It cannot reach `stop_owned`, and
    /// a failed detach is never retried as a stop (D04-CH).
    pub(crate) fn detach_durable(
        &mut self,
        target: &SessionTarget,
        scope: &crate::policy::Scope,
        plan_command: &str,
    ) -> Outcome<()> {
        if let Some(r) = self.authorise_wind_down(scope, plan_command) {
            return Outcome::Refused(r);
        }
        self.client.detach(target)
    }

    /// End this session: intent first, effect once, outcome last.
    ///
    /// The reservation is taken **before** the stop is sent, so a process that
    /// dies between the two leaves `Pending` — read by the next entry as "a
    /// stop may have happened", never as "nothing happened". Once the gate is
    /// taken there is no cancel: a second stop is refused and the only move
    /// left is `confirm_stop_durable` (D04-R).
    ///
    /// **The window between the check and the send** (Wave11Review (a) fix 2).
    /// The target is re-queried by `stop_precheck`, and protection and
    /// ownership are read from that answer — but "immediately before" was never
    /// quite true and is less true now: between that answer and
    /// `Transport::stop_owned` there is the wind-down policy decision and the
    /// journal reservation (an `O_EXCL` create and an fsync). Inside that
    /// window:
    ///
    /// * **the owner changes** — the session was handed to another attempt:
    ///   nothing here notices, and the stop is sent. The id and generation
    ///   still name the session this attempt created, so this is a stop of its
    ///   own session, not of somebody else's; what is lost is the other
    ///   attempt's claim on it.
    /// * **the generation changes** — the session was replaced after a restart:
    ///   the call still names the *old* generation, so a target that checks it
    ///   refuses, and the new session wearing the id is untouched. Tested in
    ///   this module (`a_generation_change_inside_the_send_window_is_refused_by_the_target`).
    /// * **it becomes protected** — the stop is sent and the backend decides.
    ///   Nothing here can see a protection flag set after its own read.
    ///
    /// The generation is carried by the call already: `SessionTarget` holds it
    /// and `stop_owned` receives the whole tuple, so no port change is needed
    /// for a target to refuse a mismatch. **Limit:** whether the real terminal
    /// service actually refuses on it is not observable from this crate — only
    /// that the fact it would need is sent.
    ///
    /// **Restated under the stop rule** (see `SessionHost::wind_down_permit`).
    /// Of the three legs a stop rests on, **none is re-read inside this
    /// window**, and only one of the three could be:
    ///
    /// * *the engine's record of this session* cannot change inside the window
    ///   at all — nothing here can declare or undeclare, and `withdraw` does not
    ///   touch it. There is nothing to re-read.
    /// * *reachability* is what the re-query established; re-asking would be a
    ///   second observation of a thing that may differ from the one the permit
    ///   was issued against, and the engine judged the first.
    /// * *ownership* is the one that genuinely goes stale, and it cannot be
    ///   closed: there is no field on `Transport::stop_owned` through which
    ///   "only if still mine, only if still unprotected" can be expressed, so a
    ///   re-read here would only narrow the window, never close it, and would
    ///   cost a second round trip to do it. The same holds for protection. One
    ///   is **not** invented here; the generation is the only conditional the
    ///   port actually has, and it is used.
    ///
    /// The enforcement proof is deliberately absent from that list: by the rule,
    /// a stop of the scope's own declared session does not rest on it, so a
    /// proof lapsing inside this window changes nothing. That is why the window
    /// closed for `submit_durable` (Wave16Review (b)) is not closed here —
    /// there is nothing left in it that a stop depends on.
    pub(crate) fn stop_durable(
        &mut self,
        cleared: StopCleared,
        scope: &crate::policy::Scope,
        plan_command: &str,
    ) -> Outcome<()> {
        if let Some(r) = self.authorise_wind_down(scope, plan_command) {
            return Outcome::Refused(r);
        }
        let (task, attempt) = (
            self.client.attempt.task.clone(),
            self.client.attempt.attempt.clone(),
        );
        match self.journal.status(&task, &attempt, KIND_STOP) {
            Ok(crate::provider::Stage::Absent) => {}
            // Pending, Completed or Unresolved: this attempt already stopped
            // once. One journaled stop per attempt is this cut's limit.
            Ok(_) => return Outcome::Refused(Refusal::StopInFlight),
            // An unavailable gate is never read as permission to stop without
            // one. Nothing is sent.
            Err(_) => return Outcome::Refused(Refusal::IdentityUnconfirmed),
        }
        // **Every check that can refuse without sending runs before the
        // reservation** (Wave8Review (a) fix 1), and as of pol6 so does the
        // policy decision: the caller runs `stop_precheck` and takes the
        // wind-down permit *before* calling this, so a refusal from either
        // leaves no stop row at all. The gate exists to make a *sent* stop
        // un-repeatable; a refusal sent nothing, so recording it as "maybe
        // sent" would burn the attempt's only stop and leave the session
        // unstoppable through this entry forever.
        // Not re-asserted here: `stop_precheck` re-queries, and asking twice
        // would be a second observation of a thing that may have changed
        // between them. The entry is the only caller and runs it immediately
        // before this.
        if self.journal.reserve(&task, &attempt, KIND_STOP).is_err() {
            return Outcome::Refused(Refusal::StopInFlight);
        }
        // From here the stop is on its way. Anything that goes wrong *after*
        // the reservation leaves the row `Pending` exactly as before: an
        // unknown effect stays unknown and is never cleared, and the only move
        // left is confirmation.
        let outcome = self.client.stop_send(cleared);
        if matches!(outcome, Outcome::Done(()))
            && self.journal.complete(&task, &attempt, KIND_STOP).is_err()
        {
            return Outcome::Unknown(Unknown::StopAck);
        }
        outcome
    }

    /// Settle a stop whose answer was lost — against the receipt it was issued
    /// for, and never against absence alone.
    ///
    /// Two things must both hold before a disappearance means anything: the
    /// journal must say a stop from this attempt is open, and this client must
    /// still hold the stop receipt for *this exact target*, generation
    /// included. An id re-used by a new session matches neither, so the new
    /// session is left entirely alone and nothing is stopped here — this method
    /// sends no stop at all (D04-B, D04-R).
    pub(crate) fn confirm_stop_durable(
        &mut self,
        target: &SessionTarget,
        scope: &crate::policy::Scope,
        plan_command: &str,
    ) -> Outcome<bool> {
        if let Some(r) = self.authorise_wind_down(scope, plan_command) {
            return Outcome::Refused(r);
        }
        let (task, attempt) = (
            self.client.attempt.task.clone(),
            self.client.attempt.attempt.clone(),
        );
        match self.journal.status(&task, &attempt, KIND_STOP) {
            Ok(crate::provider::Stage::Pending) => {}
            // No stop was ever reserved here, so there is nothing of this
            // attempt's to confirm. Absence of the session is not a receipt.
            Ok(crate::provider::Stage::Absent) => return Outcome::Refused(Refusal::NotOwned),
            Ok(_) => return Outcome::Refused(Refusal::StopInFlight),
            Err(_) => return Outcome::Refused(Refusal::IdentityUnconfirmed),
        }
        if !self.client.stop_receipt_for(target) {
            return Outcome::Refused(Refusal::NotOwned);
        }
        match self.client.confirm_stop(target) {
            Outcome::Done(true) => {
                if self.journal.complete(&task, &attempt, KIND_STOP).is_err() {
                    return Outcome::Unknown(Unknown::StopAck);
                }
                Outcome::Done(true)
            }
            other => other,
        }
    }
}

// ===========================================================================
// Tests — a dummy backend, observed by counters. No real session anywhere.
// ===========================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::{Basis, Support, Verdict};

    /// Every call the client made, counted. Assertions are on these counters as
    /// much as on return values: "refused" has to mean *nothing was sent*, and
    /// only a count can show that.
    #[derive(Debug, Default, Clone, PartialEq, Eq)]
    struct Calls {
        create: u32,
        list: u32,
        info: u32,
        deliver: u32,
        deliver_submitting: u32,
        submit: u32,
        read_screen: u32,
        detach: u32,
        stop: u32,
    }

    /// What the dummy should answer next, per operation.
    #[derive(Debug, Clone)]
    enum Reply {
        Ok,
        LostAck,
        Conflict,
    }

    struct Dummy {
        calls: Calls,
        sessions: Vec<SessionRecord>,
        /// Ids already held by someone else, for the create-conflict case.
        held: Vec<String>,
        create_reply: Reply,
        submit_reply: Reply,
        stop_reply: Reply,
        info_reply: Reply,
        screen: Vec<String>,
        /// Text actually written to each target, so a no_enter write can be
        /// shown to have arrived without anything having been submitted.
        written: BTreeMap<String, Vec<String>>,
        submitted: Vec<String>,
        stopped: Vec<String>,
        detached: Vec<String>,
        /// D04-R: the creation identity this fake backend reports **now**. A
        /// dummy value; re-issuing a name is modelled by changing it between
        /// the create and the stop.
        identity_now: Option<String>,
        /// Answer every `info` with this record, whatever was asked for. A real
        /// server can do exactly this — the id was re-used, or the daemon
        /// answered about its own idea of the session — and the client must not
        /// take facts from a record describing somebody else (M3 B1).
        info_override: Option<SessionRecord>,
        /// Refuse a stop whose generation no longer names a live session —
        /// what a target that is *asked* to check the generation would do.
        /// Off by default so no existing case changes.
        strict_generation: bool,
    }

    impl Dummy {
        fn new() -> Self {
            Self {
                calls: Calls::default(),
                sessions: Vec::new(),
                held: Vec::new(),
                create_reply: Reply::Ok,
                submit_reply: Reply::Ok,
                stop_reply: Reply::Ok,
                info_reply: Reply::Ok,
                screen: Vec::new(),
                written: BTreeMap::new(),
                submitted: Vec::new(),
                stopped: Vec::new(),
                detached: Vec::new(),
                info_override: None,
                strict_generation: false,
                identity_now: None,
            }
        }

        fn with(mut self, record: SessionRecord) -> Self {
            self.sessions.push(record);
            self
        }

        /// Set the creation identity this fake reports from now on. Called
        /// once before the create and again to model a re-issue.
        fn identifying(mut self, identity: &str) -> Self {
            self.identity_now = Some(identity.to_string());
            self
        }

        fn find(&self, target: &SessionTarget) -> Option<&SessionRecord> {
            self.sessions.iter().find(|s| s.target.is(target))
        }
    }

    impl Transport for Dummy {
        fn create_only(&mut self, plan: &CreatePlan) -> Outcome<CreateReceipt> {
            self.calls.create += 1;
            if self.held.contains(&plan.target.session_id) {
                return Outcome::Refused(Refusal::IdAlreadyHeld);
            }
            match self.create_reply {
                Reply::Conflict => Outcome::Refused(Refusal::IdAlreadyHeld),
                Reply::LostAck => {
                    // The server did make it; only the answer was lost. It
                    // records the attempt, which is how the listing can later
                    // prove ownership with no receipt in hand (D02-R).
                    self.held.push(plan.target.session_id.clone());
                    self.sessions.push(SessionRecord {
                        target: plan.target.clone(),
                        created_for: Some(plan.attempt.clone()),
                        protected: false,
                        ready: Readiness::Ready,
                    });
                    Outcome::Unknown(Unknown::CreateAck)
                }
                Reply::Ok => {
                    self.held.push(plan.target.session_id.clone());
                    if self.find(&plan.target).is_none() {
                        self.sessions.push(SessionRecord {
                            target: plan.target.clone(),
                            created_for: Some(plan.attempt.clone()),
                            protected: false,
                            ready: Readiness::Ready,
                        });
                    }
                    Outcome::Done(CreateReceipt {
                        target: plan.target.clone(),
                        attempt: plan.attempt.clone(),
                        creation_identity: self.identity_now.clone(),
                    })
                }
            }
        }

        fn list(&mut self, host: &str) -> Outcome<Vec<SessionRecord>> {
            self.calls.list += 1;
            Outcome::Done(
                self.sessions
                    .iter()
                    .filter(|s| s.target.host == host)
                    .cloned()
                    .collect(),
            )
        }

        fn info(&mut self, target: &SessionTarget) -> Outcome<SessionRecord> {
            self.calls.info += 1;
            if let Reply::LostAck = self.info_reply {
                return Outcome::Unknown(Unknown::ScreenRead);
            }
            if let Reply::Conflict = self.info_reply {
                return Outcome::Refused(Refusal::NotOwned);
            }
            if let Some(record) = self.info_override.clone() {
                return Outcome::Done(record);
            }
            match self.find(target) {
                Some(s) => Outcome::Done(s.clone()),
                None => Outcome::Refused(Refusal::GenerationMismatch),
            }
        }

        fn deliver(&mut self, target: &SessionTarget, text: &str, submit: bool) -> Outcome<()> {
            self.calls.deliver += 1;
            if submit {
                self.calls.deliver_submitting += 1;
            }
            self.written
                .entry(target.session_id.clone())
                .or_default()
                .push(text.to_string());
            if submit {
                self.submitted.push(target.session_id.clone());
            }
            Outcome::Done(())
        }

        fn submit(&mut self, target: &SessionTarget) -> Outcome<()> {
            self.calls.submit += 1;
            match self.submit_reply {
                Reply::LostAck => Outcome::Unknown(Unknown::SubmitAck),
                Reply::Conflict => Outcome::Refused(Refusal::SubmissionInFlight),
                Reply::Ok => {
                    self.submitted.push(target.session_id.clone());
                    Outcome::Done(())
                }
            }
        }

        fn read_screen(
            &mut self,
            target: &SessionTarget,
            lines: u32,
            _cursor: Option<&str>,
        ) -> Outcome<ScreenSlice> {
            self.calls.read_screen += 1;
            let taken: Vec<String> = self.screen.iter().take(lines as usize).cloned().collect();
            Outcome::Done(ScreenSlice {
                target: target.clone(),
                lines: taken,
                next_cursor: None,
            })
        }

        fn detach_viewer(&mut self, target: &SessionTarget) -> Outcome<()> {
            self.calls.detach += 1;
            // nondeleting-v1: detaching a viewer removes nothing. The session
            // stays in the listing, which is what the D04-CH case asserts.
            self.detached.push(target.session_id.clone());
            Outcome::Done(())
        }

        fn creation_identity(&mut self, _target: &SessionTarget) -> Option<String> {
            self.identity_now.clone()
        }

        fn stop_owned(&mut self, target: &SessionTarget) -> Outcome<()> {
            self.calls.stop += 1;
            // The generation travels with the call, so a target can refuse a
            // stop aimed at a session that no longer exists at that generation
            // instead of ending whatever now wears the id.
            if self.strict_generation && !self.sessions.iter().any(|s| s.target.is(target)) {
                return Outcome::Refused(Refusal::NotOwned);
            }
            match self.stop_reply {
                Reply::Conflict => Outcome::Refused(Refusal::NotOwned),
                Reply::LostAck => {
                    self.sessions.retain(|s| !s.target.is(target));
                    self.stopped.push(target.session_id.clone());
                    Outcome::Unknown(Unknown::StopAck)
                }
                Reply::Ok => {
                    self.sessions.retain(|s| !s.target.is(target));
                    self.stopped.push(target.session_id.clone());
                    Outcome::Done(())
                }
            }
        }
    }

    // ---------------------------------------------------------------- fixtures

    const HOST: &str = "box-a";

    fn machine() -> Machine {
        Machine("m-1".into())
    }

    fn target(id: &str, generation: u64) -> SessionTarget {
        SessionTarget {
            host: HOST.into(),
            machine: machine(),
            session_id: id.into(),
            generation,
        }
    }

    fn attempt() -> AttemptRef {
        AttemptRef {
            task: "1384".into(),
            attempt: "a-1".into(),
        }
    }

    fn other_attempt() -> AttemptRef {
        AttemptRef {
            task: "1384".into(),
            attempt: "a-2".into(),
        }
    }

    fn scope() -> Scope {
        Scope {
            consumer: Consumer::Orchestrator,
            allowed_cwd: "/work/attempt-a-1".into(),
            withdrawn: false,
        }
    }

    /// A capability report that enables the action: daemon answered, version
    /// satisfies the consumer, every required verb observed, generation known.
    fn enabling_report() -> CapabilityReport {
        CapabilityReport {
            verdicts: vec![Verdict {
                consumer: Consumer::Orchestrator,
                support: Support::Supported,
                basis: Basis::DaemonMeta,
            }],
            conflict: false,
            missing_verbs: Vec::new(),
            observed_generation: Some(7),
            cli_version: Some("0.11.4".into()),
            observed_version: Some("0.11.4".into()),
        }
    }

    /// The binary was found and printed a satisfying version, but /api/meta was
    /// never answered: installed, service down. Enables nothing (D01-B, D02-X).
    fn cli_only_report() -> CapabilityReport {
        CapabilityReport {
            verdicts: vec![Verdict {
                consumer: Consumer::Orchestrator,
                support: Support::Unknown,
                basis: Basis::CliVersionOnly,
            }],
            conflict: false,
            missing_verbs: Vec::new(),
            observed_generation: None,
            cli_version: Some("0.11.4".into()),
            observed_version: None,
        }
    }

    fn plan(id: &str, generation: u64) -> CreatePlan {
        CreatePlan {
            target: target(id, generation),
            command: "/bin/sh".into(),
            args: vec!["-c".into(), "read x".into()],
            cwd: "/work/attempt-a-1".into(),
            attempt: attempt(),
        }
    }

    fn owned_record(id: &str, generation: u64) -> SessionRecord {
        SessionRecord {
            target: target(id, generation),
            created_for: Some(attempt()),
            protected: false,
            ready: Readiness::Ready,
        }
    }

    /// Test-only windows into the client and its dummy. Assertions need to see
    /// what was *sent*, not only what was returned.
    impl SessionClient<Dummy> {
        fn calls(&self) -> Calls {
            self.transport.calls.clone()
        }

        fn sessions_snapshot(&self) -> Vec<SessionRecord> {
            self.transport.sessions.clone()
        }

        fn written_to(&self, id: &str) -> Vec<String> {
            self.transport.written.get(id).cloned().unwrap_or_default()
        }

        fn submitted(&self) -> Vec<String> {
            self.transport.submitted.clone()
        }

        fn set_screen(&mut self, lines: Vec<String>) {
            self.transport.screen = lines;
        }

        fn set_readiness(&mut self, id: &str, ready: Readiness) {
            for s in self.transport.sessions.iter_mut() {
                if s.target.session_id == id {
                    s.ready = ready;
                }
            }
        }

        fn push_session(&mut self, record: SessionRecord) {
            self.transport.sessions.push(record);
        }

        /// Drop every record the dummy would list, so a create that was sent
        /// can be followed by a listing that does not show it — the real case
        /// where a lost ack is followed by "nothing there (yet)".
        fn forget_sessions(&mut self) {
            self.transport.sessions.clear();
        }

        fn set_info_reply(&mut self, reply: Reply) {
            self.transport.info_reply = reply;
        }

        fn stopped(&self) -> Vec<String> {
            self.transport.stopped.clone()
        }

        fn set_submit_reply(&mut self, reply: Reply) {
            self.transport.submit_reply = reply;
        }

        fn set_info_override(&mut self, record: Option<SessionRecord>) {
            self.transport.info_override = record;
        }

        fn withdraw_scope(&mut self) {
            self.scope.withdrawn = true;
        }
    }

    fn client(dummy: Dummy, report: &CapabilityReport) -> SessionClient<Dummy> {
        SessionClient::new(dummy, attempt(), scope(), report)
    }

    // ------------------------------------------------------------- D02 create

    #[test]
    fn d02_n_one_synthetic_session_is_created_and_linked_to_the_attempt() {
        let mut c = client(Dummy::new(), &enabling_report());
        let p = plan("syn-1", 7);
        let got = c.create_session(&p);
        let receipt = match got {
            Outcome::Done(r) => r,
            other => panic!("expected a receipt, got {other:?}"),
        };
        assert_eq!(
            receipt.target, p.target,
            "the exact target is the one created"
        );
        assert_eq!(
            receipt.attempt,
            attempt(),
            "the receipt is linked to this attempt"
        );
        assert!(c.owns(&p.target), "the client now holds ownership evidence");
        assert_eq!(c.calls().create, 1, "exactly one creation");
    }

    #[test]
    fn d02_x_without_an_established_preflight_nothing_is_created() {
        // Installed binary, dead daemon: D01 says Unknown, so this enables
        // nothing and the creation count must stay at zero (D02-X, C07-X).
        let mut c = client(Dummy::new(), &cli_only_report());
        let got = c.create_session(&plan("syn-1", 7));
        assert_eq!(got, Outcome::Refused(Refusal::PreflightNotEstablished));
        assert_eq!(c.calls().create, 0, "no request was built at all");
    }

    #[test]
    fn d02_x_a_cwd_outside_the_attempt_scope_is_refused() {
        let mut c = client(Dummy::new(), &enabling_report());
        let mut p = plan("syn-1", 7);
        p.cwd = "/etc".into();
        assert_eq!(
            c.create_session(&p),
            Outcome::Refused(Refusal::CwdNotAllowed)
        );
        assert_eq!(c.calls().create, 0);
    }

    #[test]
    fn d02_b_two_creations_of_one_id_leave_exactly_one_owner() {
        let report = enabling_report();
        let p = plan("syn-1", 7);
        let mut first = client(Dummy::new(), &report);
        assert!(matches!(first.create_session(&p), Outcome::Done(_)));

        // A second owner asks for the same id against a backend that already
        // holds it. It must not win, and must not change what is there.
        let mut held = Dummy::new();
        held.create_reply = Reply::Conflict;
        held.held.push("syn-1".into());
        held.sessions.push(owned_record("syn-1", 7));
        let mut second = SessionClient::new(held, other_attempt(), scope(), &report);
        let got = second.create_session(&p);
        assert!(
            matches!(
                got,
                Outcome::Refused(Refusal::IdAlreadyHeld) | Outcome::Unknown(Unknown::CreateAck)
            ),
            "a losing creation is a conflict or an unknown, never a second owner: {got:?}"
        );
        assert!(
            !second.owns(&p.target),
            "the loser holds no ownership evidence"
        );
        assert_eq!(
            second.sessions_snapshot(),
            vec![owned_record("syn-1", 7)],
            "the existing session is untouched"
        );
    }

    #[test]
    fn d02_r_a_lost_create_ack_is_reconciled_by_reading_not_by_recreating() {
        let mut dummy = Dummy::new();
        dummy.create_reply = Reply::LostAck;
        let mut c = client(dummy, &enabling_report());
        let p = plan("syn-1", 7);

        let first = c.create_session(&p);
        assert_eq!(first, Outcome::Unknown(Unknown::CreateAck));
        assert!(!c.owns(&p.target), "an unknown is not ownership");
        assert_eq!(c.calls().create, 1);

        // Reconciliation reads the listing and adopts the session the server
        // actually made, and sends no second creation (D02-R).
        let again = c.reconcile_create(&p);
        assert!(
            matches!(again, Outcome::Done(_)),
            "reconciled from the listing: {again:?}"
        );
        assert_eq!(c.calls().create, 1, "no second creation was ever sent");
        assert!(
            c.calls().list >= 1,
            "ownership was re-established by reading"
        );
        assert!(c.owns(&p.target));
    }

    // ──────────── durable creation over the real journal + real policy ──────

    use crate::policy::{
        Action, Capability, EnforcementBootstrap, EnforcementVerifier, Grant, Lifetime, Platform,
        PolicyEngine, VerifierId,
    };
    use std::collections::BTreeSet;

    const TOOL: &str = "/bin/sh";
    const TARGET: &str = TOOL;
    const CHANGE: &str = "chg-1";
    const APPROVER: &str = "the-operator";
    const VERIFIER: &str = "synthetic-probe";

    fn policy_scope() -> crate::policy::Scope {
        crate::policy::Scope::new("1384", "coder", "r75link-1", "a-1")
    }

    fn spawn_ask() -> crate::policy::Request {
        crate::policy::Request {
            scope: policy_scope(),
            action: Action::Spawn { tool: TOOL.into() },
            change: Some(CHANGE.into()),
            revision: 1,
        }
    }

    /// A trusted probe. Only the verifier is synthetic — every decision is the
    /// real `PolicyEngine`'s.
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
        fn probe(&self, _scope: &crate::policy::Scope, _p: Platform) -> BTreeSet<Capability> {
            self.confined.clone()
        }
    }

    fn engine_with_evidence(confined: &[Capability]) -> PolicyEngine {
        engine_clocked(
            confined,
            Box::new(crate::policy::SystemClock::new()),
            60_000,
        )
    }

    /// The same engine with a clock the test drives and an evidence lifetime it
    /// chooses, so evidence can be made to lapse at an exact moment.
    fn engine_clocked(
        confined: &[Capability],
        clock: Box<dyn crate::policy::MonotonicClock>,
        lifetime_ms: u64,
    ) -> PolicyEngine {
        let mut engine = PolicyEngine::with_enforcement(
            Platform::Linux,
            [VerifierId(VERIFIER.to_string())],
            clock,
            // The prober is handed over once, at bootstrap, and the engine owns
            // it from there: there is no per-call parameter through which
            // another could be substituted (W4bApi, "The change").
            EnforcementBootstrap::new(
                Box::new(Probe::new(VERIFIER, confined)),
                Lifetime::from_millis(lifetime_ms).unwrap(),
            ),
        );
        // pol7: a declaration that rejects any name declares nothing, so the
        // fixture asserts its own grant was taken rather than building on a
        // scope that does not exist.
        let declared = engine.declare(
            policy_scope(),
            Grant {
                read_roots: BTreeSet::new(),
                write_roots: BTreeSet::new(),
                tools: [TOOL.to_string()].into_iter().collect(),
                hosts: BTreeSet::new(),
                outbox: None,
            },
        );
        assert!(declared.accepted(), "the fixture's own grant was accepted");
        engine
            .probe_enforcement(&policy_scope(), Lifetime::from_millis(lifetime_ms).unwrap())
            .expect("evidence installed");
        // Egress, a tool spawn and any other mutating action cross a user
        // decision boundary (C08), so the real engine answers
        // `AwaitingApproval` until a decision is on record. The decision is
        // recorded here, by an approver who is not the worker — silence never
        // approves, and nothing in these tests approves on the caller's behalf.
        // pol7: a decision must name the act it answers. Recorded with the very
        // `Action` these tests then ask for, so the approval authorises that act
        // and nothing else — an act-blind record authorises nothing at all now.
        engine.consent_mut().record_for(
            crate::policy::ActKey::for_action(&spawn_ask().action, CHANGE, 1),
            crate::policy::ConsentState::Approved {
                approver: APPROVER.to_string(),
            },
        );
        engine
    }

    /// A real, private, owner-only, canonical journal root under this build's
    /// own directory. Never beside the sources, never a shared temp dir.
    fn journal_root() -> std::path::PathBuf {
        use std::sync::atomic::{AtomicU32, Ordering};
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let exe = std::env::current_exe().expect("test binary path");
        let base = exe
            .parent()
            .and_then(|deps| deps.parent())
            .expect("build directory")
            .join("w4b-session-roots");
        std::fs::create_dir_all(&base).expect("private base");
        let root = base.join(format!(
            "journal-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&root).expect("exclusive root");
        std::fs::set_permissions(&root, std::os::unix::fs::PermissionsExt::from_mode(0o700))
            .expect("owner-only");
        std::fs::canonicalize(&root).expect("canonical")
    }

    fn real_journal(root: &std::path::Path) -> crate::attempt_store::Journal {
        crate::attempt_store::Journal::open(root).expect("journal opens")
    }

    fn durable_real(
        root: &std::path::Path,
        dummy: Dummy,
    ) -> DurableSessionClient<Dummy, crate::attempt_store::Journal> {
        DurableSessionClient::new(
            client(dummy, &enabling_report()),
            real_journal(root),
            ToolBinding::new(TOOL),
        )
    }

    #[test]
    fn a_created_session_stays_blocked_after_an_independent_reopen() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::ProcessTool]);

        let mut first = durable_real(&root, Dummy::new());
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");
        assert!(matches!(
            first.create_session_durable(&plan("syn-1", 7), &mut strict, &spawn_ask()),
            Outcome::Done(_)
        ));
        drop(strict);
        drop(first);

        let mut second = durable_real(&root, Dummy::new());
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");
        assert_eq!(
            second.create_session_durable(&plan("syn-1", 7), &mut strict, &spawn_ask()),
            Outcome::Refused(Refusal::IdAlreadyHeld),
            "the record is on disk, not in the client that wrote it"
        );
        assert_eq!(second.inner_mut().calls().create, 0);
    }

    #[test]
    fn a_pending_creation_on_disk_blocks_and_is_not_retried() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::ProcessTool]);
        real_journal(&root)
            .reserve("1384", "a-1", KIND_CREATE)
            .expect("reserved");

        let mut after_restart = durable_real(&root, Dummy::new());
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");
        assert_eq!(
            after_restart.create_session_durable(&plan("syn-1", 7), &mut strict, &spawn_ask()),
            Outcome::Refused(Refusal::IdAlreadyHeld)
        );
        assert_eq!(after_restart.inner_mut().calls().create, 0);
        drop(strict);
        assert_eq!(
            crate::attempt_store::Journal::status(&real_journal(&root), "1384", "a-1", KIND_CREATE),
            Ok(crate::attempt_store::Stage::Pending),
            "uncertain state is left as it is"
        );
    }

    #[test]
    fn a_lost_ack_leaves_the_reservation_pending_for_reading_not_recreating() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::ProcessTool]);
        let mut dummy = Dummy::new();
        dummy.create_reply = Reply::LostAck;
        let mut c = durable_real(&root, dummy);
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");

        assert_eq!(
            c.create_session_durable(&plan("syn-1", 7), &mut strict, &spawn_ask()),
            Outcome::Unknown(Unknown::CreateAck)
        );
        assert_eq!(c.inner_mut().calls().create, 1, "sent exactly once");
        drop(strict);
        assert_eq!(
            crate::attempt_store::Journal::status(&real_journal(&root), "1384", "a-1", KIND_CREATE),
            Ok(crate::attempt_store::Stage::Pending),
            "the session may exist: read for it, never create again"
        );
    }

    #[test]
    fn no_creation_without_a_current_permitted_capability() {
        let root = journal_root();
        // Enforceable evidence, but for a capability this action does not need.
        let mut engine = engine_with_evidence(&[Capability::FilesystemRead]);
        let mut c = durable_real(&root, Dummy::new());
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");

        let outcome = c.create_session_durable(&plan("syn-1", 7), &mut strict, &spawn_ask());
        assert!(
            matches!(outcome, Outcome::Refused(_)),
            "the engine did not permit a spawn: {outcome:?}"
        );
        assert_eq!(c.inner_mut().calls().create, 0);
        drop(strict);
        assert_eq!(
            crate::attempt_store::Journal::status(&real_journal(&root), "1384", "a-1", KIND_CREATE),
            Ok(crate::attempt_store::Stage::Absent),
            "a denied request leaves no reservation"
        );
    }

    #[test]
    fn no_creation_for_a_tool_outside_the_grant() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::ProcessTool]);
        let mut c = durable_real(&root, Dummy::new());
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");

        let other_tool = crate::policy::Request {
            action: Action::Spawn {
                tool: "/bin/zsh".into(),
            },
            ..spawn_ask()
        };
        let outcome = c.create_session_durable(&plan("syn-1", 7), &mut strict, &other_tool);
        assert!(
            matches!(outcome, Outcome::Refused(_)),
            "the grant names one tool: {outcome:?}"
        );
        assert_eq!(c.inner_mut().calls().create, 0);
    }

    #[test]
    fn a_permitted_tool_does_not_authorise_a_different_plan_command() {
        let root = journal_root();
        // The permitted tool and the plan's command are both real, both
        // granted-looking, and *different*. Only an exact match may act.
        let mut engine = engine_with_evidence(&[Capability::ProcessTool]);
        let mut c = durable_real(&root, Dummy::new());
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");

        let other_command = CreatePlan {
            command: "/bin/zsh".into(),
            ..plan("syn-1", 7)
        };
        let outcome = c.create_session_durable(&other_command, &mut strict, &spawn_ask());
        assert!(
            matches!(outcome, Outcome::Refused(_)),
            "the permit names /bin/sh; the plan runs /bin/zsh: {outcome:?}"
        );
        assert_eq!(c.inner_mut().calls().create, 0);
        drop(strict);
        assert_eq!(
            crate::attempt_store::Journal::status(&real_journal(&root), "1384", "a-1", KIND_CREATE),
            Ok(crate::attempt_store::Stage::Absent),
            "and nothing was reserved for a plan nobody authorised"
        );
    }

    #[test]
    fn authority_for_one_attempt_does_not_create_for_another() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::ProcessTool]);
        // A client whose own attempt is a-2, holding an ask for a-1's scope.
        let mut c = DurableSessionClient::new(
            SessionClient::new(
                Dummy::new(),
                AttemptRef {
                    task: "1384".into(),
                    attempt: "a-2".into(),
                },
                scope(),
                &enabling_report(),
            ),
            real_journal(&root),
            ToolBinding::new(TOOL),
        );
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");

        let outcome = c.create_session_durable(&plan("syn-1", 7), &mut strict, &spawn_ask());
        assert!(
            matches!(outcome, Outcome::Refused(_)),
            "a permit for a-1 is not authority to create for a-2: {outcome:?}"
        );
        assert_eq!(c.inner_mut().calls().create, 0);
        drop(strict);
        assert_eq!(
            crate::attempt_store::Journal::status(&real_journal(&root), "1384", "a-2", KIND_CREATE),
            Ok(crate::attempt_store::Stage::Absent)
        );
    }

    // ───────────────────── Host2Review fix 2: nothing is read before authority
    //
    // `reconcile_create` lists before its own ownership checks, which is why it
    // is now private to this module. These cases pin the property that matters
    // for every entry a crate caller still has — the two durable methods — by
    // counting what the transport was asked for, not by reading the code.

    #[test]
    fn the_reconcile_entry_reads_nothing_before_it_is_authorised() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::ProcessTool]);
        // A listing that would happily confirm ownership, if anything looked.
        let mut c = durable_real(&root, Dummy::new().with(owned_record("syn-1", 7)));
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");

        // Nothing was ever created through this handle, so step 2 refuses —
        // before the transport is touched.
        let outcome = c.reconcile_create_durable(&plan("syn-1", 7), &mut strict, &spawn_ask());

        assert_eq!(outcome, Outcome::Refused(Refusal::NotOwned));
        let calls = c.inner_mut().calls();
        assert_eq!(calls.list, 0, "no listing");
        assert_eq!(calls.info, 0, "no record read");
        assert_eq!(calls.create, 0);
    }

    #[test]
    fn the_reconcile_entry_reads_nothing_when_the_ask_is_for_another_action() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::ProcessTool]);
        let mut c = durable_real(&root, Dummy::new().with(owned_record("syn-1", 7)));
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");
        let read_instead = crate::policy::Request {
            action: Action::Read {
                path: "/work/attempt-a-1/x".into(),
            },
            ..spawn_ask()
        };

        let outcome = c.reconcile_create_durable(&plan("syn-1", 7), &mut strict, &read_instead);

        assert_eq!(outcome, Outcome::Refused(Refusal::ScopeLost));
        let calls = c.inner_mut().calls();
        assert_eq!(calls.list, 0);
        assert_eq!(calls.info, 0);
    }

    #[test]
    fn the_create_entry_reads_nothing_before_it_is_authorised() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::ProcessTool]);
        let mut c = durable_real(&root, Dummy::new().with(owned_record("syn-1", 7)));
        let mut strict = engine.strict(&policy_scope()).expect("enforceable");
        let other_command = CreatePlan {
            command: "/bin/zsh".into(),
            ..plan("syn-1", 7)
        };

        let outcome = c.create_session_durable(&other_command, &mut strict, &spawn_ask());

        assert!(matches!(outcome, Outcome::Refused(_)), "{outcome:?}");
        let calls = c.inner_mut().calls();
        assert_eq!(calls.list, 0);
        assert_eq!(calls.info, 0);
        assert_eq!(calls.create, 0);
    }

    // ─────────────────────────────── Boundaries.md §1 hardening (reconcile)

    #[test]
    fn a_listed_session_is_not_adopted_without_a_create_this_client_sent() {
        // The host reports `created_for`; it is derived from what the creator
        // declared at spawn, so anyone able to spawn there can name us.
        let dummy = Dummy::new().with(owned_record("syn-1", 7));
        let mut c = client(dummy, &enabling_report());

        assert_eq!(
            c.reconcile_create(&plan("syn-1", 7)),
            Outcome::Refused(Refusal::NotOwned),
            "no create was ever sent, so there is nothing to reconcile"
        );
        assert!(!c.owns(&target("syn-1", 7)), "ownership was not minted");
        assert_eq!(c.calls().create, 0, "and nothing was sent to fix it");
    }

    #[test]
    fn a_same_id_session_started_with_another_command_is_not_the_planned_one() {
        let mut dummy = Dummy::new().with(owned_record("syn-1", 7));
        dummy.create_reply = Reply::LostAck;
        let mut c = client(dummy, &enabling_report());
        assert_eq!(
            c.create_session(&plan("syn-1", 7)),
            Outcome::Unknown(Unknown::CreateAck)
        );

        let other_command = CreatePlan {
            command: "/bin/zsh".into(),
            ..plan("syn-1", 7)
        };
        assert_eq!(
            c.reconcile_create(&other_command),
            Outcome::Refused(Refusal::NotOwned),
            "the target is not the plan"
        );
        let other_cwd = CreatePlan {
            cwd: "/work/attempt-a-1/sub".into(),
            ..plan("syn-1", 7)
        };
        assert_eq!(
            c.reconcile_create(&other_cwd),
            Outcome::Refused(Refusal::NotOwned)
        );
        assert!(!c.owns(&target("syn-1", 7)));
        assert_eq!(c.calls().create, 1, "still exactly one create, ever");
    }

    #[test]
    fn a_record_held_for_another_attempt_is_never_adopted() {
        let theirs = SessionRecord {
            created_for: Some(other_attempt()),
            ..owned_record("syn-1", 7)
        };
        let mut dummy = Dummy::new().with(theirs);
        dummy.create_reply = Reply::LostAck;
        let mut c = client(dummy, &enabling_report());
        assert_eq!(
            c.create_session(&plan("syn-1", 7)),
            Outcome::Unknown(Unknown::CreateAck)
        );
        assert_eq!(
            c.reconcile_create(&plan("syn-1", 7)),
            Outcome::Refused(Refusal::IdAlreadyHeld)
        );
        assert!(!c.owns(&target("syn-1", 7)));
    }

    #[test]
    fn an_absent_listing_is_not_a_licence_to_create_again() {
        let mut dummy = Dummy::new();
        dummy.create_reply = Reply::LostAck;
        let mut c = client(dummy, &enabling_report());
        assert_eq!(
            c.create_session(&plan("syn-1", 7)),
            Outcome::Unknown(Unknown::CreateAck)
        );
        c.forget_sessions();
        assert_eq!(
            c.reconcile_create(&plan("syn-1", 7)),
            Outcome::Unknown(Unknown::CreateAck),
            "not there *yet* is not never happened"
        );
        assert_eq!(c.calls().create, 1, "no replay of a create already sent");
        assert!(!c.owns(&target("syn-1", 7)));
    }

    #[test]
    fn a_write_revalidates_ownership_at_the_same_target_every_time() {
        // Same host, same id, same generation — and held for another attempt.
        // The receipt is this client's past claim; it is not evidence that the
        // live session is still the one it was issued for.
        let mut c = owning_client(vec![]);
        c.set_info_override(Some(SessionRecord {
            created_for: Some(other_attempt()),
            ..owned_record("syn-1", 7)
        }));

        assert_eq!(
            c.deliver_no_enter(&target("syn-1", 7), "echo hi"),
            Outcome::Refused(Refusal::NotOwned),
            "an old receipt does not authorise a write to someone else's session"
        );
        assert!(
            c.written_to("syn-1").is_empty(),
            "and nothing was written while finding out"
        );
    }

    #[test]
    fn a_stop_revalidates_ownership_at_the_same_target_every_time() {
        let mut c = owning_client(vec![]);
        c.set_info_override(Some(SessionRecord {
            created_for: Some(other_attempt()),
            ..owned_record("syn-1", 7)
        }));

        assert_eq!(
            c.stop(&target("syn-1", 7)),
            Outcome::Refused(Refusal::NotOwned)
        );
        assert_eq!(
            c.calls().stop,
            0,
            "zero stops for another attempt's session"
        );
    }

    #[test]
    fn a_protected_session_is_still_refused_as_protected_not_as_unowned() {
        // Protection is the louder fact and is reported first, even though a
        // missing `created_for` would also refuse: an operator reading
        // "not yours" about the controller would be told the wrong thing.
        let mut c = owning_client(vec![]);
        c.set_info_override(Some(SessionRecord {
            created_for: None,
            protected: true,
            ..owned_record("syn-1", 7)
        }));

        assert_eq!(
            c.stop(&target("syn-1", 7)),
            Outcome::Refused(Refusal::ProtectedSession)
        );
        assert_eq!(
            c.deliver_no_enter(&target("syn-1", 7), "echo hi"),
            Outcome::Refused(Refusal::ProtectedSession)
        );
        assert_eq!(c.calls().stop, 0);
        assert!(c.written_to("syn-1").is_empty());
    }

    // ------------------------------------------------- D03 delivery and screen

    /// Set up a client that owns `syn-1` at generation 7, ready.
    fn owning_client(extra: Vec<SessionRecord>) -> SessionClient<Dummy> {
        let mut dummy = Dummy::new().with(owned_record("syn-1", 7));
        for r in extra {
            dummy = dummy.with(r);
        }
        let mut c = client(dummy, &enabling_report());
        assert!(matches!(
            c.create_session(&plan("syn-1", 7)),
            Outcome::Done(_)
        ));
        c
    }

    #[test]
    fn d03_n_a_marker_reaches_exactly_one_session_and_is_confirmed_on_its_screen() {
        let mut c = owning_client(vec![owned_record("syn-2", 7)]);
        let t = target("syn-1", 7);
        assert_eq!(c.deliver_no_enter(&t, "MARK-1"), Outcome::Done(()));
        assert_eq!(c.written_to("syn-1"), vec!["MARK-1".to_string()]);
        assert!(c.written_to("syn-2").is_empty(), "no other session changed");

        c.set_screen(vec!["$ MARK-1".into()]);
        assert_eq!(c.confirm_on_screen(&t, 10, "MARK-1"), Outcome::Done(true));
        assert_eq!(c.calls().read_screen, 1, "one bounded read");
    }

    #[test]
    fn d03_b_a_prefix_match_is_not_the_target_and_no_enter_never_submits() {
        // `syn-1` is owned; `syn-1x` merely starts with the same characters.
        let mut c = owning_client(vec![owned_record("syn-1x", 7)]);
        let prefix_victim = target("syn-1x", 7);
        assert_eq!(
            c.deliver_no_enter(&prefix_victim, "MARK-1"),
            Outcome::Refused(Refusal::NotOwned),
            "a session this attempt did not create is never written to"
        );
        assert_eq!(c.calls().deliver, 0);

        // And the owned target's no_enter write submits nothing by itself.
        assert_eq!(
            c.deliver_no_enter(&target("syn-1", 7), "MARK-1"),
            Outcome::Done(())
        );
        assert_eq!(
            c.calls().deliver_submitting,
            0,
            "no submit flag was ever set"
        );
        assert_eq!(
            c.calls().submit,
            0,
            "no separate submission happened either"
        );
        assert!(c.submitted().is_empty(), "nothing was submitted anywhere");
    }

    #[test]
    fn d03_x_a_generation_mismatch_or_unknown_readiness_sends_nothing() {
        let mut c = owning_client(vec![]);
        // Same id, later generation: the name survived a restart, the session
        // did not. Nothing is delivered to it.
        assert_eq!(
            c.deliver_no_enter(&target("syn-1", 8), "MARK-1"),
            Outcome::Refused(Refusal::GenerationMismatch)
        );
        assert_eq!(c.calls().deliver, 0);

        // Readiness that is merely unknown is not readiness.
        c.set_readiness("syn-1", Readiness::Unknown);
        assert_eq!(
            c.deliver_no_enter(&target("syn-1", 7), "MARK-1"),
            Outcome::Refused(Refusal::ReadinessUnknown)
        );
        assert_eq!(c.calls().deliver, 0, "still nothing sent");
    }

    #[test]
    fn d03_x_a_failed_screen_read_does_not_cause_a_second_submission() {
        let mut c = owning_client(vec![]);
        let t = target("syn-1", 7);
        assert_eq!(c.deliver_no_enter(&t, "MARK-1"), Outcome::Done(()));
        assert_eq!(c.submit(&t), Outcome::Done(()));
        let after_first = c.calls().submit;

        // The screen cannot be read. That is an observation problem, and a
        // submission is never repeated to fix one (D03-X).
        c.set_screen(vec![]);
        assert_eq!(c.confirm_on_screen(&t, 10, "MARK-1"), Outcome::Done(false));
        assert_eq!(c.calls().submit, after_first, "no re-submission");
    }

    #[test]
    fn d03_r_a_lost_submit_ack_stays_unknown_and_is_read_not_resent() {
        let mut dummy = Dummy::new().with(owned_record("syn-1", 7));
        dummy.submit_reply = Reply::LostAck;
        let mut c = client(dummy, &enabling_report());
        assert!(matches!(
            c.create_session(&plan("syn-1", 7)),
            Outcome::Done(_)
        ));
        let t = target("syn-1", 7);

        assert_eq!(c.deliver_no_enter(&t, "MARK-1"), Outcome::Done(()));
        assert_eq!(c.submit(&t), Outcome::Unknown(Unknown::SubmitAck));
        assert_eq!(c.calls().submit, 1);

        // A second submission to the same target is refused while the first is
        // unresolved: the evidence has to be read first, not overwritten.
        assert_eq!(c.submit(&t), Outcome::Refused(Refusal::SubmissionInFlight));
        assert_eq!(c.calls().submit, 1, "exactly one submission was ever sent");
    }

    // -------------------------------------------------- D04 detach and stop

    #[test]
    fn d04_b_absence_alone_is_not_a_confirmed_stop() {
        // No stop was ever sent for this target and it is not listed. That is
        // absence, not a confirmed stop: without this client's own receipt
        // there is nothing here to confirm (D04-B).
        let mut c = owning_client(vec![]);
        let t = target("syn-9", 7);
        assert_eq!(c.confirm_stop(&t), Outcome::Refused(Refusal::NotOwned));
        assert_eq!(c.calls().stop, 0, "and nothing was stopped to tidy up");
    }

    #[test]
    fn d04_ch_detaching_a_viewer_deletes_nothing() {
        let mut c = owning_client(vec![]);
        let t = target("syn-1", 7);
        assert_eq!(c.detach(&t), Outcome::Done(()));
        assert_eq!(c.calls().stop, 0, "detach is not a stop");
        assert_eq!(
            c.sessions_snapshot(),
            vec![owned_record("syn-1", 7)],
            "the session is still there after the viewer left"
        );
        assert!(c.owns(&t), "ownership survives a detach");
    }

    #[test]
    fn d04_n_stopping_an_own_session_removes_that_id_only() {
        let mut c = owning_client(vec![owned_record("syn-2", 7)]);
        assert_eq!(c.stop(&target("syn-1", 7)), Outcome::Done(()));
        assert_eq!(c.calls().stop, 1);
        assert_eq!(
            c.sessions_snapshot(),
            vec![owned_record("syn-2", 7)],
            "the neighbouring shell is still alive"
        );
    }

    #[test]
    fn d04_x_a_protected_or_unowned_session_is_never_stopped() {
        let controller = SessionRecord {
            target: target("controller", 7),
            created_for: None,
            protected: true,
            ready: Readiness::Ready,
        };
        let mut c = owning_client(vec![controller, owned_record("someone-else", 7)]);

        assert_eq!(
            c.stop(&target("controller", 7)),
            Outcome::Refused(Refusal::ProtectedSession)
        );
        assert_eq!(
            c.stop(&target("someone-else", 7)),
            Outcome::Refused(Refusal::NotOwned)
        );
        // Another attempt's session, even of the same task, is not this
        // attempt's to end (C07-B).
        assert_eq!(
            c.calls().stop,
            0,
            "zero stop calls for protected or unowned"
        );
    }

    #[test]
    fn d04_b_a_stop_that_two_sessions_could_satisfy_is_refused_not_guessed() {
        let mut c = owning_client(vec![]);
        // Two generations of the same id are visible; "stop syn-1" alone does
        // not say which, so nothing is stopped (D04 boundary).
        c.push_session(owned_record("syn-1", 8));
        assert_eq!(
            c.stop_by_id(HOST, "syn-1"),
            Outcome::Refused(Refusal::StopAmbiguous)
        );
        assert_eq!(c.calls().stop, 0);
    }

    #[test]
    fn d04_b_an_id_resolved_by_prefix_is_refused() {
        let mut c = owning_client(vec![]);
        // "syn" is a prefix of "syn-1" and of nothing else — and a prefix is
        // still not an id (D03-B applied to the lifecycle path).
        assert_eq!(
            c.stop_by_id(HOST, "syn"),
            Outcome::Refused(Refusal::PrefixOnlyMatch)
        );
        assert_eq!(c.calls().stop, 0);
    }

    #[test]
    fn d04_r_a_lost_stop_ack_is_confirmed_against_the_old_receipt_only() {
        let mut dummy = Dummy::new().with(owned_record("syn-1", 7));
        dummy.stop_reply = Reply::LostAck;
        let mut c = client(dummy, &enabling_report());
        assert!(matches!(
            c.create_session(&plan("syn-1", 7)),
            Outcome::Done(_)
        ));

        assert_eq!(
            c.stop(&target("syn-1", 7)),
            Outcome::Unknown(Unknown::StopAck)
        );
        assert_eq!(c.calls().stop, 1);

        // The id is re-used by someone else at a new generation. The earlier
        // stop is reconciled against the receipt it was issued for — the new
        // session is not touched, and not reported as "already stopped".
        c.push_session(SessionRecord {
            target: target("syn-1", 9),
            created_for: Some(other_attempt()),
            protected: false,
            ready: Readiness::Ready,
        });
        assert_eq!(c.confirm_stop(&target("syn-1", 7)), Outcome::Done(true));
        assert_eq!(c.calls().stop, 1, "no second stop was sent");
        assert_eq!(
            c.sessions_snapshot(),
            vec![SessionRecord {
                target: target("syn-1", 9),
                created_for: Some(other_attempt()),
                protected: false,
                ready: Readiness::Ready,
            }],
            "the re-used id belongs to someone else and is left alone"
        );
    }

    // --------------------------------------------------------- scope and C07

    #[test]
    fn c07_r_a_withdrawn_scope_stops_new_work_and_is_not_widened() {
        let mut c = owning_client(vec![]);
        c.withdraw_scope();
        let t = target("syn-1", 7);
        assert_eq!(
            c.create_session(&plan("syn-9", 7)),
            Outcome::Refused(Refusal::ScopeLost)
        );
        assert_eq!(
            c.deliver_no_enter(&t, "MARK-1"),
            Outcome::Refused(Refusal::ScopeLost)
        );
        assert_eq!(c.submit(&t), Outcome::Refused(Refusal::ScopeLost));
        assert_eq!(
            c.calls().create,
            1,
            "only the original creation ever happened"
        );
        assert_eq!(c.calls().deliver, 0);
        assert_eq!(c.calls().submit, 0);
        // A stop of its own session is still allowed: withdrawal stops new work
        // and asks for a safe wind-down, it does not strand what was started.
        assert_eq!(c.stop(&t), Outcome::Done(()));
    }

    #[test]
    fn refusals_carry_a_stable_code_and_no_caller_data() {
        for r in [
            Refusal::PreflightNotEstablished,
            Refusal::ScopeLost,
            Refusal::IdAlreadyHeld,
            Refusal::PrefixOnlyMatch,
            Refusal::GenerationMismatch,
            Refusal::MachineMismatch,
            Refusal::NotOwned,
            Refusal::ProtectedSession,
            Refusal::ReadinessUnknown,
            Refusal::StopAmbiguous,
            Refusal::CwdNotAllowed,
            Refusal::EvidenceIndistinguishable,
            Refusal::IdentityUnconfirmed,
            Refusal::SubmissionInFlight,
        ] {
            let code = r.code();
            assert!(!code.is_empty());
            assert_eq!(code.to_string(), r.to_string());
            assert!(
                code.chars().all(|ch| ch.is_ascii_lowercase() || ch == '_'),
                "{code} is a token, not a sentence"
            );
        }
    }

    #[test]
    fn d03_x_another_machine_with_the_same_id_is_a_different_session() {
        let mut c = owning_client(vec![]);
        let elsewhere = SessionTarget {
            host: HOST.into(),
            machine: Machine("m-2".into()),
            session_id: "syn-1".into(),
            generation: 7,
        };
        assert_eq!(
            c.deliver_no_enter(&elsewhere, "MARK-1"),
            Outcome::Refused(Refusal::MachineMismatch)
        );
        assert_eq!(c.calls().deliver, 0);
    }

    // ------------------------------------------------- M3 B1 (readiness identity)

    #[test]
    fn m3_b1_readiness_facts_from_another_session_authorise_nothing() {
        // The write path used to take `ready` and `protected` from whatever the
        // probe answered, without checking which session it described. A record
        // for the same id at the next generation — the re-used-id trap — then
        // supplied the facts that authorised a write to the original target.
        let cases = [
            (
                SessionRecord {
                    target: target("syn-1", 8),
                    created_for: Some(attempt()),
                    protected: false,
                    ready: Readiness::Ready,
                },
                Refusal::GenerationMismatch,
            ),
            (
                SessionRecord {
                    target: target("syn-other", 7),
                    created_for: Some(attempt()),
                    protected: false,
                    ready: Readiness::Ready,
                },
                Refusal::NotOwned,
            ),
        ];
        for (answer, expected) in cases {
            let mut c = owning_client(vec![]);
            c.set_info_override(Some(answer));
            let t = target("syn-1", 7);
            assert_eq!(
                c.deliver_no_enter(&t, "MARK-1"),
                Outcome::Refused(expected),
                "a probe answer about another session is not evidence about this one"
            );
            assert_eq!(c.calls().deliver, 0, "nothing was written");
            assert_eq!(c.submit(&t), Outcome::Refused(expected));
            assert_eq!(c.calls().submit, 0, "nothing was submitted");
        }
    }

    // ------------------------------------------- M3 B2 (unresolved submission)

    /// A client whose submit acknowledgements are lost, owning `syn-1`.
    fn lossy_submit_client() -> SessionClient<Dummy> {
        let mut dummy = Dummy::new().with(owned_record("syn-1", 7));
        dummy.submit_reply = Reply::LostAck;
        let mut c = client(dummy, &enabling_report());
        assert!(matches!(
            c.create_session(&plan("syn-1", 7)),
            Outcome::Done(_)
        ));
        c
    }

    // REPLACED (M5 B1): `m3_b2_screen_evidence_resolves_an_unknown_submission`
    // stood here. It settled an unknown submission on the needle `"MARK-1"` —
    // the very string `deliver_no_enter` had just written onto the screen — so
    // it asserted that evidence of a *delivery* settles a *submission*, and it
    // would have passed even if the submit keystroke never landed. Its
    // replacements are `m5_b1_*` below: the echo settles nothing, evidence
    // equal to the delivered text is refused outright, and a genuine
    // post-submission marker settles it through an explicit act. The negative
    // case it paired with (`m3_b2_absent_screen_evidence_resolves_nothing`) was
    // correct and is kept unchanged.
    #[test]
    fn m3_b2_absent_screen_evidence_resolves_nothing() {
        let mut c = lossy_submit_client();
        let t = target("syn-1", 7);
        assert_eq!(c.deliver_no_enter(&t, "MARK-1"), Outcome::Done(()));
        assert_eq!(c.submit(&t), Outcome::Unknown(Unknown::SubmitAck));

        // The marker is not there. That is not evidence that the submission
        // failed — it is no evidence at all, so the unknown stands and the
        // target stays unsubmittable rather than being retried blindly.
        c.set_screen(vec!["$ something else".into()]);
        assert_eq!(c.confirm_on_screen(&t, 10, "MARK-1"), Outcome::Done(false));
        assert_eq!(c.submit(&t), Outcome::Refused(Refusal::SubmissionInFlight));
        assert_eq!(
            c.calls().submit,
            1,
            "still exactly one submission ever sent"
        );
    }

    // ------------------------------------ M5 B1 (delivery echo is not a submission)

    #[test]
    fn m5_b1_the_delivered_echo_does_not_settle_a_submission() {
        // The screen shows the text `deliver_no_enter` wrote onto it. That is
        // proof the text arrived — not that the submit keystroke did. Settling
        // an unknown submission on it is settling a submission with evidence of
        // a delivery, which is the one thing this module says a screen string
        // cannot answer.
        let mut c = lossy_submit_client();
        let t = target("syn-1", 7);
        assert_eq!(c.deliver_no_enter(&t, "MARK-1"), Outcome::Done(()));
        assert_eq!(c.submit(&t), Outcome::Unknown(Unknown::SubmitAck));

        c.set_screen(vec!["$ MARK-1".into()]);
        assert_eq!(c.confirm_on_screen(&t, 10, "MARK-1"), Outcome::Done(true));
        assert_eq!(
            c.submit(&t),
            Outcome::Refused(Refusal::SubmissionInFlight),
            "the echo of the delivered text settles nothing about the submission"
        );
        assert_eq!(
            c.calls().submit,
            1,
            "still exactly one submission ever sent"
        );
    }

    #[test]
    fn m5_b1_evidence_equal_to_the_delivered_text_is_refused_outright() {
        let mut c = lossy_submit_client();
        let t = target("syn-1", 7);
        assert_eq!(c.deliver_no_enter(&t, "MARK-1"), Outcome::Done(()));
        assert_eq!(c.submit(&t), Outcome::Unknown(Unknown::SubmitAck));

        // The client knows what it delivered, so it can say *why* this is not
        // evidence instead of quietly answering `false`.
        c.set_screen(vec!["$ MARK-1".into()]);
        assert_eq!(
            c.settle_submission(&t, "MARK-1", 10, c.submission_unresolved(&t)),
            Outcome::Refused(Refusal::EvidenceIndistinguishable)
        );
        assert_eq!(c.submit(&t), Outcome::Refused(Refusal::SubmissionInFlight));
    }

    #[test]
    fn m5_b1_a_post_submission_marker_settles_it() {
        // Evidence the command alone produces — a prompt change, its output —
        // is distinguishable from the echo, and it is an explicit act rather
        // than a side effect of reading.
        let mut c = lossy_submit_client();
        let t = target("syn-1", 7);
        assert_eq!(c.deliver_no_enter(&t, "MARK-1"), Outcome::Done(()));
        assert_eq!(c.submit(&t), Outcome::Unknown(Unknown::SubmitAck));

        c.set_screen(vec!["$ MARK-1".into(), "RESULT-OK".into(), "$ ".into()]);
        assert_eq!(
            c.settle_submission(&t, "RESULT-OK", 10, c.submission_unresolved(&t)),
            Outcome::Done(true)
        );
        assert_eq!(c.calls().submit, 1, "no resend was used to settle it");

        c.set_submit_reply(Reply::Ok);
        assert_eq!(c.submit(&t), Outcome::Done(()));
        assert_eq!(c.calls().submit, 2);
    }

    #[test]
    fn m5_b1_an_absent_post_submission_marker_settles_nothing() {
        let mut c = lossy_submit_client();
        let t = target("syn-1", 7);
        assert_eq!(c.deliver_no_enter(&t, "MARK-1"), Outcome::Done(()));
        assert_eq!(c.submit(&t), Outcome::Unknown(Unknown::SubmitAck));

        // Only the echo is there: silence about the submission is not evidence
        // against it either, so the target stays unsubmittable.
        c.set_screen(vec!["$ MARK-1".into()]);
        assert_eq!(
            c.settle_submission(&t, "RESULT-OK", 10, c.submission_unresolved(&t)),
            Outcome::Done(false)
        );
        assert_eq!(c.submit(&t), Outcome::Refused(Refusal::SubmissionInFlight));
        assert_eq!(c.calls().submit, 1);
    }

    // ---------------------------------- M5 B2 (stop needs current identity)

    #[test]
    fn m5_b2_stop_refuses_when_the_probe_cannot_confirm_the_target() {
        // (a) the probe does not answer: protection is unevaluated and the
        // receipt is only this client's past claim, so nothing is stopped.
        let mut c = owning_client(vec![]);
        c.set_info_reply(Reply::LostAck);
        assert_eq!(
            c.stop(&target("syn-1", 7)),
            Outcome::Refused(Refusal::IdentityUnconfirmed)
        );
        assert_eq!(c.calls().stop, 0, "zero stop calls");
        assert!(c.stopped().is_empty());
    }

    #[test]
    fn m5_b2_stop_refuses_a_probe_answer_about_another_session() {
        // (b) a record for a different session reporting protected:false is not
        // this target's non-protection — the same hole already closed on the
        // write path.
        let mut c = owning_client(vec![]);
        c.set_info_override(Some(SessionRecord {
            target: target("syn-other", 7),
            created_for: Some(attempt()),
            protected: false,
            ready: Readiness::Ready,
        }));
        assert_eq!(
            c.stop(&target("syn-1", 7)),
            Outcome::Refused(Refusal::NotOwned)
        );
        assert_eq!(c.calls().stop, 0);
        assert!(c.stopped().is_empty());
    }

    // ------------------------------------- the window between check and send

    /// Wave11Review (a) fix 2: the gap between the last re-query and the send
    /// is real, and the journal reservation widened it. What happens when the
    /// world changes inside it is decided by the **target**, not by the check:
    /// the generation travels with the call, so a target asked to check it
    /// refuses a stop aimed at a session that no longer exists at that
    /// generation, and the session now wearing the id is left alone.
    #[test]
    fn a_generation_change_inside_the_send_window_is_refused_by_the_target() {
        let mut c = client(Dummy::new(), &enabling_report());
        c.transport.strict_generation = true;
        let p = plan("syn-1", 7);
        assert!(matches!(c.create_session(&p), Outcome::Done(_)));
        c.transport.sessions.push(owned_record("syn-1", 7));

        // The check passes: at this moment the session is this attempt's.
        let cleared = c.stop_precheck(&p.target).expect("nothing refuses it");

        // Inside the window the session is replaced — same id, new generation.
        c.transport.sessions.clear();
        c.transport.sessions.push(owned_record("syn-1", 8));

        let outcome = c.stop_send(cleared);

        assert_eq!(
            outcome,
            Outcome::Refused(Refusal::NotOwned),
            "the stop names generation 7, which no longer exists"
        );
        assert!(
            c.transport
                .sessions
                .iter()
                .any(|s| s.target.generation == 8),
            "and the session now wearing the id was not touched"
        );
        assert!(c.stopped().is_empty());
    }

    /// The same window with the check's own answer still true: nothing changed,
    /// so the send goes through. The control for the case above — a refusal
    /// there must be the change, not the strict target.
    #[test]
    fn an_unchanged_window_still_sends_the_stop() {
        let mut c = client(Dummy::new(), &enabling_report());
        c.transport.strict_generation = true;
        let p = plan("syn-1", 7);
        assert!(matches!(c.create_session(&p), Outcome::Done(_)));
        c.transport.sessions.push(owned_record("syn-1", 7));

        let cleared = c.stop_precheck(&p.target).expect("nothing refuses it");

        assert_eq!(c.stop_send(cleared), Outcome::Done(()));
        assert_eq!(c.stopped(), &["syn-1".to_string()]);
    }

    // ------------------------------------- D04-R: the creation's own identity

    /// **D04-R / item 5, the case that matters.** The backend re-issues the
    /// same id *and* generation to a new session and records it for **this very
    /// attempt**, so every fact the entry compared before agrees: ownership
    /// (the receipt), the record's `created_for`, the generation, readiness.
    /// Only the creation identity disagrees, and it refuses.
    ///
    /// Measured on the predecessor (`host14b-logs/870-red-item5-d04r.log`):
    /// `d04r_a_reissued_name_recorded_for_this_attempt_is_the_open_case` shows
    /// `stop_precheck` **clearing** there, so the stop would be sent.
    #[test]
    fn a_reissued_creation_identity_refuses_the_stop_and_sends_nothing() {
        let mut c = client(Dummy::new().identifying("epoch-1"), &enabling_report());
        let p = plan("syn-1", 7);
        assert!(matches!(c.create_session(&p), Outcome::Done(_)));
        c.transport.sessions.push(owned_record("syn-1", 7));

        // Ours is gone and the name was re-issued: the backend now reports a
        // different creation identity for the same (id, generation).
        c.transport.identity_now = Some("epoch-2".into());

        assert_eq!(
            c.stop_precheck(&p.target).err(),
            Some(Refusal::IdentityReissued),
            "the name was re-issued, so leg 2 refuses instead of passing"
        );
        assert_eq!(c.calls().stop, 0, "and nothing was sent");
        assert!(
            c.transport.sessions.iter().any(|s| s.target.is(&p.target)),
            "the session now wearing the name was not touched"
        );
    }

    /// The control: an unchanged identity still clears. Without this the
    /// refusal above could be "any backend that answers is refused".
    #[test]
    fn an_unchanged_creation_identity_still_clears_the_stop() {
        let mut c = client(Dummy::new().identifying("epoch-1"), &enabling_report());
        let p = plan("syn-1", 7);
        assert!(matches!(c.create_session(&p), Outcome::Done(_)));
        c.transport.sessions.push(owned_record("syn-1", 7));

        assert!(
            c.stop_precheck(&p.target).is_ok(),
            "same creation, same identity: nothing refuses it"
        );
    }

    /// **What happens when the backend supplies none**, stated as a test rather
    /// than only in prose: the comparison does not run and the stop proceeds on
    /// the three legs as before. Not a mismatch (that would make every honest
    /// transport unstoppable) and not a match (nothing was compared). The
    /// re-use hole stays open for such a backend — see `Host14.md`.
    #[test]
    fn a_backend_that_supplies_no_creation_identity_is_neither_matched_nor_refused() {
        let mut c = client(Dummy::new(), &enabling_report());
        let p = plan("syn-1", 7);
        assert!(matches!(c.create_session(&p), Outcome::Done(_)));
        c.transport.sessions.push(owned_record("syn-1", 7));

        assert_eq!(
            c.transport.creation_identity(&p.target),
            None,
            "this backend supplies none"
        );
        assert!(
            c.stop_precheck(&p.target).is_ok(),
            "so the check cannot run and the stop proceeds as before"
        );
    }

    /// And the half that makes the pair a real comparison: a receipt with no
    /// identity against a backend that now reports one. Still not a mismatch —
    /// this client never held an identity to disagree with.
    #[test]
    fn a_receipt_without_an_identity_does_not_refuse_against_a_backend_that_has_one() {
        let mut c = client(Dummy::new(), &enabling_report());
        let p = plan("syn-1", 7);
        assert!(matches!(c.create_session(&p), Outcome::Done(_)));
        c.transport.sessions.push(owned_record("syn-1", 7));

        c.transport.identity_now = Some("epoch-9".into());

        assert!(
            c.stop_precheck(&p.target).is_ok(),
            "nothing was compared, so nothing disagrees"
        );
    }

    // --------------------------------------- the permit -> effect window

    /// A clock the test drives, shared by value-copies.
    #[derive(Clone)]
    struct SharedClock(std::sync::Arc<std::sync::atomic::AtomicU64>);

    impl SharedClock {
        fn new() -> Self {
            Self(std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0)))
        }
        fn advance(&self, ms: u64) {
            self.0.fetch_add(ms, std::sync::atomic::Ordering::Relaxed);
        }
    }

    impl crate::policy::MonotonicClock for SharedClock {
        fn now_ms(&self) -> u64 {
            self.0.load(std::sync::atomic::Ordering::Relaxed)
        }
    }

    /// A journal whose `reserve` takes time — which is what `O_EXCL` plus an
    /// fsync does. Everything else is the real journal's answer.
    struct SlowJournal {
        inner: crate::attempt_store::Journal,
        clock: SharedClock,
        /// Raised by the test *after* the cheap steps, so only the window under
        /// test pays it.
        cost_ms: std::sync::Arc<std::sync::atomic::AtomicU64>,
    }

    impl crate::provider::AttemptJournal for SlowJournal {
        fn status(
            &self,
            task: &str,
            attempt: &str,
            kind: &str,
        ) -> Result<crate::provider::Stage, crate::provider::JournalRefusal> {
            crate::provider::AttemptJournal::status(&self.inner, task, attempt, kind)
        }

        fn reserve(
            &self,
            task: &str,
            attempt: &str,
            kind: &str,
        ) -> Result<(), crate::provider::JournalRefusal> {
            let out = crate::provider::AttemptJournal::reserve(&self.inner, task, attempt, kind);
            // The fsync lands here, and so does the lapse.
            self.clock
                .advance(self.cost_ms.load(std::sync::atomic::Ordering::Relaxed));
            out
        }

        fn complete(
            &self,
            task: &str,
            attempt: &str,
            kind: &str,
        ) -> Result<(), crate::provider::JournalRefusal> {
            crate::provider::AttemptJournal::complete(&self.inner, task, attempt, kind)
        }

        // store9's three, forwarded to the real journal.
        //
        // **They have to be stated.** They are defaulted on the port, and a
        // wrapper that forwards only the old three silently gets a
        // `reserve_write_ahead` that makes no promise and a `dispatch` that
        // answers `Unknown` — "possibly sent" — for a gate where nothing was
        // ever sent. That is exactly how the refused-submit case below started
        // passing a settle it must refuse, which is how this was found.
        fn reserve_write_ahead(
            &self,
            task: &str,
            attempt: &str,
            kind: &str,
        ) -> Result<(), crate::provider::JournalRefusal> {
            let out = crate::provider::AttemptJournal::reserve_write_ahead(
                &self.inner,
                task,
                attempt,
                kind,
            );
            // The fsync lands here, and so does the lapse.
            self.clock
                .advance(self.cost_ms.load(std::sync::atomic::Ordering::Relaxed));
            out
        }

        fn mark_dispatched(
            &self,
            task: &str,
            attempt: &str,
            kind: &str,
        ) -> Result<(), crate::provider::JournalRefusal> {
            crate::provider::AttemptJournal::mark_dispatched(&self.inner, task, attempt, kind)
        }

        fn dispatch(
            &self,
            task: &str,
            attempt: &str,
            kind: &str,
        ) -> Result<crate::attempt_store::Dispatch, crate::provider::JournalRefusal> {
            crate::provider::AttemptJournal::dispatch(&self.inner, task, attempt, kind)
        }
    }

    /// A durable client whose journal reservation costs `cost_ms`.
    fn durable_slow(
        root: &std::path::Path,
        dummy: Dummy,
        clock: SharedClock,
        cost_ms: std::sync::Arc<std::sync::atomic::AtomicU64>,
    ) -> DurableSessionClient<Dummy, SlowJournal> {
        DurableSessionClient::new(
            client(dummy, &enabling_report()),
            SlowJournal {
                inner: real_journal(root),
                clock,
                cost_ms,
            },
            ToolBinding::new(TOOL),
        )
    }

    /// Wave16Review (b), submit: the permit is consumed first and the journal
    /// reservation — `O_EXCL` plus an fsync — happens after it, so evidence
    /// that lapses during the reservation is not noticed and the keystroke goes
    /// out under it.
    ///
    /// The evidence here lasts 50 ms and the reservation costs 80 ms, so the
    /// proof is gone by the time anything is sent.
    #[test]
    fn a_submit_whose_evidence_lapses_during_the_reservation_is_refused() {
        let root = journal_root();
        let clock = SharedClock::new();
        let mut engine = engine_clocked(
            &[Capability::ProcessTool, Capability::ProcessInput],
            Box::new(clock.clone()),
            50,
        );
        // Typing is its own act: it needs its own declaration and its own
        // decision, or the refusal below would be "nobody approved a delivery"
        // rather than "the evidence lapsed", which is the wrong reason.
        let declared =
            engine.declare_delivery(policy_scope(), [TOOL.to_string()].into_iter().collect());
        assert!(declared.accepted());
        // Declaring bumps the scope generation, which invalidates the proof
        // installed a moment ago, so the evidence is installed after the last
        // declaration — the same order `engine_for` uses in the entry.
        engine
            .probe_enforcement(&policy_scope(), Lifetime::from_millis(50).unwrap())
            .expect("evidence installed");
        engine.consent_mut().record_for(
            crate::policy::ActKey::for_action(&Action::Deliver { tool: TOOL.into() }, CHANGE, 1),
            crate::policy::ConsentState::Approved {
                approver: APPROVER.to_string(),
            },
        );
        let cost = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let mut c = durable_slow(&root, Dummy::new(), clock, cost.clone());
        let target = target("syn-1", 7);
        {
            let mut strict = engine.strict(&policy_scope()).expect("enforceable");
            assert!(matches!(
                c.create_session_durable(&plan("syn-1", 7), &mut strict, &spawn_ask()),
                Outcome::Done(_)
            ));
        }
        // From here the reservation costs more than the evidence has left.
        cost.store(80, std::sync::atomic::Ordering::Relaxed);
        let mut strict = engine.strict(&policy_scope()).expect("still enforceable");

        let ask = crate::policy::Request {
            scope: policy_scope(),
            action: Action::Deliver { tool: TOOL.into() },
            change: Some(CHANGE.into()),
            revision: 1,
        };
        let outcome = c.submit_durable(&target, &mut strict, &ask, TOOL);

        assert_eq!(
            outcome,
            Outcome::Refused(Refusal::ScopeLost),
            "evidence that lapsed inside the window must refuse, not send"
        );
        assert!(
            c.client.submitted().is_empty(),
            "and the keystroke was never sent"
        );
        // The documented consequence: the gate is taken and the row is
        // `Pending`, with nothing sent. A second keystroke cannot follow.
        assert_eq!(
            crate::provider::AttemptJournal::status(
                &real_journal(&root),
                "1384",
                "a-1",
                KIND_SUBMIT
            ),
            Ok(crate::provider::Stage::Pending),
        );
    }

    /// **Wave19Review, finding 1 — Red.** A submit refused *after* its
    /// reservation leaves `Pending`, and `settle_submission_durable` reads any
    /// `Pending` as "a submission is open". So a marker the session already
    /// shows — not delivered by this client, so `echoes_delivery` does not
    /// exclude it — settles a submission that **never left this process**.
    ///
    /// The reviewer's sequence exactly: deliver nothing; let `submit_durable`
    /// reserve and then refuse under lapsed evidence; settle on a pre-existing
    /// marker. Today that answers `Done(true)` and writes `Completed`.
    #[test]
    fn a_refused_submit_must_not_be_settleable_as_a_succeeded_one() {
        let root = journal_root();
        let clock = SharedClock::new();
        let mut engine = engine_clocked(
            &[Capability::ProcessTool, Capability::ProcessInput],
            Box::new(clock.clone()),
            50,
        );
        let declared =
            engine.declare_delivery(policy_scope(), [TOOL.to_string()].into_iter().collect());
        assert!(declared.accepted());
        engine
            .probe_enforcement(&policy_scope(), Lifetime::from_millis(50).unwrap())
            .expect("evidence installed");
        engine.consent_mut().record_for(
            crate::policy::ActKey::for_action(&Action::Deliver { tool: TOOL.into() }, CHANGE, 1),
            crate::policy::ConsentState::Approved {
                approver: APPROVER.to_string(),
            },
        );
        let cost = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let mut c = durable_slow(&root, Dummy::new(), clock, cost.clone());
        let target = target("syn-1", 7);
        {
            let mut strict = engine.strict(&policy_scope()).expect("enforceable");
            assert!(matches!(
                c.create_session_durable(&plan("syn-1", 7), &mut strict, &spawn_ask()),
                Outcome::Done(_)
            ));
        }

        let ask = crate::policy::Request {
            scope: policy_scope(),
            action: Action::Deliver { tool: TOOL.into() },
            change: Some(CHANGE.into()),
            revision: 1,
        };

        // **Nothing is delivered.** The reservation then costs more than the
        // evidence has left, so the submit reserves and refuses.
        cost.store(80, std::sync::atomic::Ordering::Relaxed);
        {
            let mut strict = engine.strict(&policy_scope()).expect("still enforceable");
            assert_eq!(
                c.submit_durable(&target, &mut strict, &ask, TOOL),
                Outcome::Refused(Refusal::ScopeLost),
                "the submit refuses under lapsed evidence"
            );
        }
        assert!(
            c.client.submitted().is_empty(),
            "and the keystroke was never sent"
        );
        assert_eq!(
            crate::provider::AttemptJournal::status(
                &real_journal(&root),
                "1384",
                "a-1",
                KIND_SUBMIT
            ),
            Ok(crate::provider::Stage::Pending),
            "the row is Pending with nothing sent — the documented price of refusing"
        );

        // The session already shows this text. It was never delivered by this
        // client, so `echoes_delivery` does not exclude it.
        c.client.transport.screen = vec!["MARK-1".to_string()];

        // Evidence is re-armed so that settling is judged on the journal, not
        // refused earlier for a lapsed proof.
        cost.store(0, std::sync::atomic::Ordering::Relaxed);
        engine
            .probe_enforcement(&policy_scope(), Lifetime::from_millis(60_000).unwrap())
            .expect("evidence re-installed");
        let mut strict = engine.strict(&policy_scope()).expect("enforceable again");

        let settled = c.settle_submission_durable(&target, "MARK-1", 10, &mut strict, &ask, TOOL);

        assert_eq!(
            settled,
            Outcome::Refused(Refusal::SubmissionNotSent),
            "a submission that never left this process cannot be settled by a sighting"
        );
        assert_eq!(
            crate::provider::AttemptJournal::status(
                &real_journal(&root),
                "1384",
                "a-1",
                KIND_SUBMIT
            ),
            Ok(crate::provider::Stage::Pending),
            "and the row is not completed"
        );
    }

    /// **Wave19Review finding 2 — the pinned case.** Delivery is deliberately
    /// ungated, and this is what that is allowed to mean: repeated deliveries
    /// all land, **no submit row is ever written**, and the submission gate is
    /// still `Absent` afterwards, so the one irreversible step in D03 is
    /// untouched by any number of deliveries (`D03-B`: no_enter never submits).
    ///
    /// The contrast is the point: `submit_durable` reserves, delivery does not,
    /// and the spec asks for serialization of 제출 only (`../in/D.md:49`).
    #[test]
    fn a_delivery_needs_no_durable_record_and_cannot_submit() {
        let root = journal_root();
        let mut engine = engine_with_evidence(&[Capability::ProcessTool, Capability::ProcessInput]);
        let declared =
            engine.declare_delivery(policy_scope(), [TOOL.to_string()].into_iter().collect());
        assert!(declared.accepted());
        engine
            .probe_enforcement(&policy_scope(), Lifetime::from_millis(60_000).unwrap())
            .expect("evidence installed");
        engine.consent_mut().record_for(
            crate::policy::ActKey::for_action(&Action::Deliver { tool: TOOL.into() }, CHANGE, 1),
            crate::policy::ConsentState::Approved {
                approver: APPROVER.to_string(),
            },
        );
        let mut c = durable_real(&root, Dummy::new());
        let target = target("syn-1", 7);
        {
            let mut strict = engine.strict(&policy_scope()).expect("enforceable");
            assert!(matches!(
                c.create_session_durable(&plan("syn-1", 7), &mut strict, &spawn_ask()),
                Outcome::Done(_)
            ));
        }

        let ask = crate::policy::Request {
            scope: policy_scope(),
            action: Action::Deliver { tool: TOOL.into() },
            change: Some(CHANGE.into()),
            revision: 1,
        };

        // Three deliveries, all authorised, all landing.
        for text in ["MARK-1", "MARK-2", "MARK-3"] {
            let mut strict = engine.strict(&policy_scope()).expect("enforceable");
            assert_eq!(
                c.deliver_no_enter_durable(&target, text, &mut strict, &ask, TOOL),
                Outcome::Done(()),
                "delivery is not rate-limited by any durable gate"
            );
        }

        // Nothing was submitted by any of them (D03-B).
        assert!(
            c.client.submitted().is_empty(),
            "no_enter never submits, however many times it is called"
        );
        // And no record was written for the delivery act, so the submission
        // gate is untouched and the single keystroke is still available.
        assert_eq!(
            crate::provider::AttemptJournal::status(
                &real_journal(&root),
                "1384",
                "a-1",
                KIND_SUBMIT
            ),
            Ok(crate::provider::Stage::Absent),
            "delivery writes no submit row: the one gated act is still unspent"
        );
    }
}
