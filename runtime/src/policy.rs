//! C07/C08 — private typed policy engine: scope binding, canonical
//! capabilities, externally verified enforcement, and user consent.
//!
//! Pure and local. This module grants nothing real: it never spawns a process,
//! opens a socket, reads a credential or touches a store. It decides, and a
//! caller that holds a [`Permit`] is the one that would act. No CLI, MCP, SDK
//! or HTTP semantics of the existing Node packages are changed by this module.
//!
//! The gate order mirrors the measured order of `prepareWorkerSandbox`
//! (`guards/worker-sandbox.ts:360-389`, read-only characterization, not
//! executed here): platform support, then command/scope binding, then
//! control-root and policy checks, all before any effect. What that guard does
//! *not* model — consent (C08) and revocation — has no current contract and is
//! new here; see `Policy.md`.
//!
//! Everything fails closed: an unknown scope, a revoked or stale consent, or
//! enforcement that is not externally verified for the *same* scope is a
//! denial, never a default allow.
//!
//! # What bounds `wind_down_firsts`
//!
//! One entry per `(scope, session)` ever declared for wind-down, and **no
//! eviction**: write-once has to outlive a withdrawal, so the record cannot be
//! removed when the declaration is, and nothing here can tell a session that
//! has ended from one that merely has no current declaration — a session that
//! ended is exactly the case a re-issued name must still be caught against.
//!
//! So the only bound this module owns is the one above: the number of distinct
//! pairs an engine is *given*. An entry is a `SessionRef` and two small fields;
//! a withdrawal and a re-declaration of the same pair add nothing, and a
//! re-declaration with a witness strengthens the existing entry rather than
//! adding one (pol12). What it is **not** bounded by is time: this module
//! holds no clock for the map, and the engine's own lifetime — how long a
//! `PolicyEngine` lives, and whether a new one starts empty — is decided by
//! the entry that constructs it, not here. Stating a lifetime would be
//! inventing one this module does not own.
//!
//! If a bound is wanted, it belongs to whoever owns that lifetime, and it has
//! to say what happens to a pair it drops: dropping one re-opens the
//! write-once answer for that session, which is the defect
//! `declare_wind_down` exists to prevent.

#![allow(dead_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

/// Process-unique identity source for engines and proofs.
///
/// Identities are opaque u64s, never derived from any field a caller controls,
/// so two identically configured engines (or two probes of the same boundary)
/// are still distinguishable. Monotonic within the process and never reused.
static NEXT_IDENTITY: AtomicU64 = AtomicU64::new(1);

fn next_identity() -> u64 {
    NEXT_IDENTITY.fetch_add(1, Ordering::Relaxed)
}

/// Opaque identity of one engine instance.
///
/// Drawn from a **process-global** counter, so two engines in one process never
/// share an id — but a freshly started process restarts the sequence and the
/// ids repeat across processes. That is harmless only because a [`Permit`] has
/// no serialisation and cannot leave the process: the cross-engine check it
/// backs (see [`PolicyEngine::consume`]) is a within-process check. If a permit
/// ever becomes something that can be written down or sent, this identity stops
/// being sufficient and has to become one that is unique across processes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct EngineId(u64);

/// Opaque identity of one *minting* of an enforcement proof.
///
/// Cloning a proof keeps its identity — a clone is the same evidence, not new
/// evidence — but a second [`verify_enforcement`] call, i.e. a second probe,
/// always yields a different one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct ProofInstance(u64);

/// The single-use state of one permit, shared by every clone of it.
///
/// This is what makes "single use" a property of the *authorisation* rather
/// than of one engine's bookkeeping: a spent permit carried to another engine
/// is visibly spent there too, and cloning a permit does not buy a second use.
/// Identity is by pointer: two independently issued permits are never equal.
#[derive(Clone)]
struct SpendToken(Arc<AtomicBool>);

impl SpendToken {
    fn new() -> Self {
        Self(Arc::new(AtomicBool::new(false)))
    }

    fn spent(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    /// Marks the permit spent. `false` if it already was.
    fn spend(&self) -> bool {
        !self.0.swap(true, Ordering::SeqCst)
    }
}

impl PartialEq for SpendToken {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for SpendToken {}

impl std::fmt::Debug for SpendToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never prints an address: only whether the single use was taken.
        f.debug_tuple("SpendToken").field(&self.spent()).finish()
    }
}

/// The one-use installation state of one *minting* of enforcement evidence,
/// shared by every clone of the proof that carries it.
///
/// A proof is evidence of one probe, and installing it is one use of that
/// evidence. Because the state lives behind the same `Arc` in every clone,
/// retaining a copy and installing it later — into the same engine after a
/// re-arm, over newer evidence, or into a brand-new engine that never probed —
/// is refused: the single installation was already taken, wherever it happened.
///
/// What this does **not** do: it cannot prove where a proof came from, and it
/// cannot make a never-installed proof fresh. A clone that has never been
/// installed anywhere still installs, however old its probe is; only a *second*
/// installation is detectable. Origin and live freshness need an engine-minted
/// challenge and a host-side ttl or revocation signal respectively, both still
/// open (`Freshness.md`, `EpochReview.md` residual 1-2).
#[derive(Clone, PartialEq, Eq)]
struct AcceptanceToken(SpendToken);

impl AcceptanceToken {
    fn new() -> Self {
        Self(SpendToken::new())
    }

    /// Takes the single installation. `false` if it was already taken.
    fn take(&self) -> bool {
        self.0.spend()
    }
}

impl std::fmt::Debug for AcceptanceToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never prints an address: only whether the installation was taken.
        f.debug_tuple("AcceptanceToken")
            .field(&self.0.spent())
            .finish()
    }
}

/// Host platforms on which a real isolation boundary is modelled at all.
///
/// Mirrors the guard's `["darwin", "linux"]` admission test. Anything else is
/// `Unsupported` and is refused before any other gate runs: a boundary we
/// cannot enforce is not a boundary.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Platform {
    Darwin,
    Linux,
    /// A platform the product is specified for and CI builds on, with **no
    /// modelled enforcement mechanism**.
    ///
    /// `13-execution.md` WIN-X asks of Windows only "npm shim, 경로·잠금·문자열
    /// 왕복, ConPTY·중단 처리, 서비스와 기존 세션 보존" — a shim, path and
    /// locking round-trip, console handling and preservation duties. None of
    /// those is a boundary anything is confined by, and the same file states
    /// "환경 변수만 바꾸는 방식은 충분하지 않다" while H07 refuses isolation
    /// claimed by environment alone. So there is a rule here, and the rule is
    /// that nothing is enforceable yet: every decision answers
    /// [`Denial::EnforcementNotModelledOnPlatform`] by name — never the macOS
    /// answer, and never a silent allow.
    Windows,
    /// A platform nobody has decided about: `13-execution.md`'s "결정 필요"
    /// row (Intel Mac, Linux musl, Windows arm64, mobile, web). Distinct from
    /// [`Platform::Windows`]: there the product is specified and the
    /// enforcement is missing; here the target itself is undecided.
    Unsupported,
}

impl Platform {
    /// `true` only for platforms with a modelled enforcement mechanism.
    pub fn supported(self) -> bool {
        matches!(self, Platform::Darwin | Platform::Linux)
    }

    /// Whether evidence about `capability` is enforceable **on this platform**.
    ///
    /// Stated per capability rather than per platform so that a runner which
    /// proves one mechanism and not another can be answered honestly later;
    /// today the spec answers whole platforms:
    ///
    /// * **Darwin** (MAC-A: "서명·격리 속성 … 권한 거부, 서비스 보존") and
    ///   **Linux** (LIN-X: "POSIX 권한·symlink, PTY·프로세스 정리") both name
    ///   OS-level separation to be proven, and both are in the guard's
    ///   `["darwin", "linux"]` admission test, so a probe there is
    ///   falsifiable for every modelled capability.
    /// * **Windows** names no enforcement mechanism at all (see the variant).
    /// * **Unsupported** is undecided, and an undecided target is never
    ///   treated as a proven one.
    ///
    /// The `capability` argument is deliberately taken and deliberately
    /// unused per platform today: the answer is "all or none" because that is
    /// what the spec says, not because the shape cannot express more.
    pub fn enforces(self, capability: Capability) -> bool {
        let _ = capability;
        match self {
            Platform::Darwin | Platform::Linux => true,
            Platform::Windows | Platform::Unsupported => false,
        }
    }

    /// The refusal this platform answers when nothing is enforceable on it.
    /// Never the other platform's answer, and never silence.
    pub(crate) fn unenforceable_denial(self) -> Denial {
        match self {
            Platform::Windows => Denial::EnforcementNotModelledOnPlatform,
            Platform::Darwin | Platform::Linux | Platform::Unsupported => {
                Denial::PlatformUnsupported
            }
        }
    }
}

/// The identity a request is bound to: task, role, session and attempt.
///
/// All four take part in equality. C07-B: the same role on a *different*
/// attempt is a different scope and re-runs every gate from the start.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Scope {
    pub task: String,
    pub role: String,
    pub sid: String,
    pub attempt: String,
}

impl Scope {
    /// Builds a scope from borrowed parts, preserving the exact bytes of each
    /// identifier (C01: identifiers are never normalised or re-cased).
    pub fn new(task: &str, role: &str, sid: &str, attempt: &str) -> Self {
        Self {
            task: task.to_string(),
            role: role.to_string(),
            sid: sid.to_string(),
            attempt: attempt.to_string(),
        }
    }
}

/// The canonical capability families. The engine answers in these terms only;
/// a request is normalised to exactly one of them before any policy lookup, so
/// a new word in a request can never become a new authority.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Capability {
    /// Reading the filesystem inside a declared read root.
    FilesystemRead,
    /// Writing the filesystem inside a declared write root.
    FilesystemWrite,
    /// Running a tool or child process from the declared tool set.
    ProcessTool,
    /// Delivering input into a tool that is already running. A separate act
    /// from starting it: "start this tool" and "type this into it" are two
    /// decisions, and neither stands in for the other (C08).
    ProcessInput,
    /// Winding a session down: detaching from it, stopping it, confirming the
    /// stop. Its own act, and in the safe direction — it ends something this
    /// attempt already created and adds no new external effect. Neither
    /// starting a tool nor typing into one stands in for ending it, and ending
    /// it stands in for neither.
    ProcessStop,
    /// Outbound network to a declared host.
    Egress,
    /// Writing the task's own report into its declared outbox.
    Report,
}

/// A concrete thing a caller wants to do, before canonicalisation.
///
/// Each variant carries its target: a path, a tool name or a host. The target
/// matters for consent (C08 binds a decision to a target) and for grant
/// membership, and is echoed back in a denial so the caller learns *what* was
/// refused without the engine inventing a wider permission.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    Read {
        path: String,
    },
    Write {
        path: String,
    },
    Spawn {
        tool: String,
    },
    /// Delivering input into an already-running tool. Additive: `Spawn` keeps
    /// its exact meaning, and no existing decision, grant or permit changes.
    Deliver {
        tool: String,
    },
    /// Winding down a session this attempt owns: releasing it, or stopping it.
    ///
    /// The act names *which* session (id and generation) so the engine can check
    /// the target against its own declaration rather than against a tool name,
    /// and *which verb*, so that release and stop are separate decisions. The
    /// facts travel with the act because there are things about a live session
    /// only the caller can see; everything the engine can answer from its own
    /// state, it answers there — see [`PolicyEngine::wind_down_gate`].
    WindDown {
        tool: String,
        session: SessionRef,
        verb: WindDownVerb,
        facts: WindDown,
    },
    Egress {
        host: String,
    },
    Report {
        outbox: String,
    },
}

/// Exactly which session a wind-down is about: the id *and* the generation it
/// was created at. A re-used id at a later generation is a different session.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct SessionRef {
    pub id: String,
    pub generation: u64,
}

impl SessionRef {
    #[must_use]
    pub fn new(id: impl Into<String>, generation: u64) -> Self {
        SessionRef {
            id: id.into(),
            generation,
        }
    }
}

/// Which *creation* a session was, as distinct from which name it answers to.
///
/// An id and a generation are both issued by the backend, so a backend that
/// re-issues the same pair hands out a different session wearing a declared
/// name: leg 1 then holds on the engine's record, leg 2 on a stale receipt and
/// leg 3 on a backend answering about the new session, and the stop lands on
/// something nobody declared. This is the fact that tells those apart — a mint
/// nonce or creation time, opaque and minted at creation, recorded by the
/// declaration and re-stated by the stop.
///
/// It is **not** a field of [`SessionRef`]: that is the declaration's lookup
/// key, and a key that carried the witness would make an un-witnessed request
/// a lookup miss (`WindDownUndeclared`) rather than the named refusal this
/// is. It is a number rather than a string so the facts stay `Copy`, and it is
/// never rendered, compared only for equality.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct CreationWitness(std::num::NonZeroU64);

impl CreationWitness {
    /// The witness for a creation identity the **transport observed** at
    /// creation — `creation_identity` as
    /// [`crate::session_client::Transport::creation_identity`] answers it.
    ///
    /// This is the only way to obtain one, and that is the point. A witness the
    /// caller chose proves self-consistency and nothing else: the same caller
    /// declares it and re-states it, so any number it likes passes both legs.
    /// Derived here from the identity's digest, the comparison the stop makes
    /// is between two readings of a fact neither the caller nor the engine
    /// mints — if the backend re-issued the session, the identity differs and
    /// the derived witness differs with it.
    ///
    /// `None` when the identity is blank, and when the transport supplies none
    /// at all there is nothing to derive from: the declaration is un-witnessed,
    /// and a stop for it is reachable only while the scope still holds current
    /// enforceable evidence (see [`Denial::WindDownUnwitnessed`]). The engine
    /// refuses rather than inventing a stand-in.
    ///
    /// Not reversible and never rendered: the identity is a backend string, and
    /// 64 bits of its digest is all that crosses into the facts.
    #[must_use]
    pub fn observed(creation_identity: &str) -> Option<Self> {
        if creation_identity.trim().is_empty() {
            return None;
        }
        let digest = crate::snapshot::sha256(creation_identity.as_bytes());
        let mut value: u64 = 0;
        for byte in digest.as_bytes().iter().take(16) {
            value = (value << 4) ^ u64::from(*byte);
        }
        Self::new(value)
    }

    /// The witness a creation minted, or `None` for zero.
    ///
    /// Zero is not a witness: it is what an uninitialised field, a default and
    /// a dropped value all look like, and a witness that three different
    /// absences can forge would compare equal to each of them. Rejecting it
    /// here keeps "no witness" one thing — [`Option::None`] — rather than two,
    /// and the niche it leaves means an optional witness costs no tag byte.
    ///
    /// **Private since pol11** (was `pub`): a public constructor over a caller's
    /// own number is exactly the self-consistency hole
    /// [`CreationWitness::observed`] closes. Callers derive; only `observed`
    /// calls this.
    fn new(value: u64) -> Option<Self> {
        std::num::NonZeroU64::new(value).map(CreationWitness)
    }
}

/// The three wind-down verbs. They are different acts, not three settings of
/// one: each is separately declared-against, separately refusable, separately
/// revocable, and no permit of one is spendable as another.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum WindDownVerb {
    /// Let go of this attempt's viewer. Destroys nothing: the session keeps
    /// running, ownership is unchanged, and it stays readable. Requires the
    /// declared target and observed ownership — nothing else.
    Release,
    /// End the session. Irreversible, so it additionally requires that the stop
    /// be enforceable.
    Stop,
    /// Confirm a stop that has already been asked for: it sends nothing, and
    /// settles a session the entry has already seen end.
    ///
    /// Requires leg 1 (declared, and armed when the session was started) and
    /// leg 2 (owned now), and **never** leg 3: there is no transport to judge,
    /// because nothing is transmitted. Refusing it on a session that has gone
    /// quiet would leave exactly the un-settled stop it exists to close.
    ///
    /// It is its own act end to end: its own consent target, so a refusal or
    /// revocation of a stop does not answer it and its own does not answer a
    /// stop, and its own permit record, so neither is spendable as the other.
    ConfirmStop,
}

/// One observation the caller makes about the session being wound down.
///
/// Three-way on purpose: *not having looked* is not *having looked and found
/// nothing*. Both refuse, and they refuse differently, so a caller can tell a
/// missing probe from a negative answer.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Fact {
    /// Nobody looked, or the probe did not answer. Refuses, and says so.
    #[default]
    NotObserved,
    /// Looked, and the answer is no.
    ObservedFalse,
    /// Looked, and the answer is yes.
    ObservedTrue,
}

impl Fact {
    /// Whether this fact was observed and is true. `NotObserved` is never true.
    #[must_use]
    pub fn holds(self) -> bool {
        matches!(self, Fact::ObservedTrue)
    }
}

/// The closed set of facts a wind-down is decided on.
///
/// Supplied by the caller, who is the only one that can see the session. The
/// engine judges them; it observes nothing itself and asks for nothing more.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WindDown {
    /// This attempt still owns the exact session being wound down — the same id
    /// *and* generation. The engine checks its own declaration independently;
    /// this is the caller's separate statement that the live session still
    /// answers to it, and **both** must agree.
    pub owns_session: Fact,
    /// The entry's observation, **now**, that the session still answers: a
    /// stop sent at this moment would reach it rather than going into the dark.
    ///
    /// This is a *transport* fact and nothing else. The engine has no port, no
    /// socket and no process, so it cannot see whether a session answers; what
    /// it can see — that this scope held enforceable evidence when it declared
    /// the session — it answers from its own record and never takes the
    /// caller's word for (see [`PolicyEngine::declare_wind_down`]). Naming it
    /// "enforceable" invited the two to be read as one assertion, which they
    /// are not. Not consulted for a [`WindDownVerb::Release`].
    pub session_reachable: Fact,
    /// The creation the caller is winding down, re-stated from the session's
    /// birth. `None` is "the port did not carry one", which is not a mismatch:
    /// it is optional on the port, and it is *required* for a stop or a
    /// confirm-stop of a witnessed declaration, or of any session the scope
    /// holds no current enforceable evidence for — the case where leg 1 rests
    /// on a record alone and nothing else would notice a re-issue.
    pub creation_witness: Option<CreationWitness>,
}

impl WindDown {
    /// The two caller legs observed and true, and **no** creation witness: a
    /// caller that re-states a witness says so by setting
    /// [`WindDown::creation_witness`] itself. The engine's own leg 1 is not
    /// here at all and cannot be stated from the caller's side.
    #[must_use]
    pub fn owned_and_reachable() -> Self {
        WindDown {
            owns_session: Fact::ObservedTrue,
            session_reachable: Fact::ObservedTrue,
            creation_witness: None,
        }
    }

    /// The same two caller legs, re-stating the creation this wind-down is
    /// about.
    #[must_use]
    pub fn owned_and_reachable_at(witness: CreationWitness) -> Self {
        WindDown {
            creation_witness: Some(witness),
            ..WindDown::owned_and_reachable()
        }
    }
}

/// The prefix that keeps a delivery's consent target distinct from the spawn
/// target for the same tool. A human who approved `tool-a` approved starting
/// it; a delivery asks against `deliver:tool-a`, which nobody has answered.
pub const DELIVER_TARGET_PREFIX: &str = "deliver:";

/// The prefix that keeps a wind-down's consent target distinct from both the
/// spawn and the delivery target for the same tool. Approving `tool-a`
/// approved starting it; nobody has answered `stop:tool-a`.
pub const WIND_DOWN_TARGET_PREFIX: &str = "stop:";

/// The prefix a non-destructive release's consent target carries. Distinct
/// from every other prefix, so approving, refusing or revoking a release never
/// answers for a stop.
pub const RELEASE_TARGET_PREFIX: &str = "release:";

/// The prefix a confirm-stop's consent target carries. Its own key, not the
/// stop's: a human who refused `stop:tool-a` refused sending a stop, which is
/// not an answer about settling one that was already sent, and an answer about
/// settling is not permission to send. Neither direction borrows the other.
pub const CONFIRM_STOP_TARGET_PREFIX: &str = "confirm-stop:";

impl Action {
    /// The single canonical capability this action reduces to.
    pub fn capability(&self) -> Capability {
        match self {
            Action::Read { .. } => Capability::FilesystemRead,
            Action::Write { .. } => Capability::FilesystemWrite,
            Action::Spawn { .. } => Capability::ProcessTool,
            Action::Deliver { .. } => Capability::ProcessInput,
            Action::WindDown { .. } => Capability::ProcessStop,
            Action::Egress { .. } => Capability::Egress,
            Action::Report { .. } => Capability::Report,
        }
    }

    /// The action's target, as named by the caller.
    pub fn target(&self) -> &str {
        match self {
            Action::Read { path } | Action::Write { path } => path,
            Action::Spawn { tool } | Action::Deliver { tool } | Action::WindDown { tool, .. } => {
                tool
            }
            Action::Egress { host } => host,
            Action::Report { outbox } => outbox,
        }
    }

    /// The target a user decision is bound to.
    ///
    /// For every action that existed before, this is exactly `target()` — no
    /// decision already recorded changes meaning. A delivery asks against a
    /// distinct target, so an approval given for starting a tool is never
    /// consumed for typing into it, and the reverse is equally true.
    pub fn consent_target(&self) -> String {
        match self {
            Action::Deliver { tool } => format!("{DELIVER_TARGET_PREFIX}{tool}"),
            // One target per verb: a refusal or revocation of a stop says
            // nothing about a release, and neither answers for the other.
            Action::WindDown {
                tool,
                verb: WindDownVerb::Stop,
                ..
            } => format!("{WIND_DOWN_TARGET_PREFIX}{tool}"),
            Action::WindDown {
                tool,
                verb: WindDownVerb::Release,
                ..
            } => format!("{RELEASE_TARGET_PREFIX}{tool}"),
            Action::WindDown {
                tool,
                verb: WindDownVerb::ConfirmStop,
                ..
            } => format!("{CONFIRM_STOP_TARGET_PREFIX}{tool}"),
            other => other.target().to_string(),
        }
    }

    /// Whether this action crosses a user decision boundary (C08): cost,
    /// external transmission, privilege widening or operational mutation.
    /// Reads and the task's own report do not; writes, tools and egress do.
    /// Listed positively: every consenting variant is named here, so adding an
    /// action forces a deliberate choice at compile time instead of inheriting
    /// "needs consent" from a negative match.
    pub fn needs_consent(&self) -> bool {
        match self {
            Action::Write { .. }
            | Action::Spawn { .. }
            | Action::Deliver { .. }
            | Action::Egress { .. } => true,
            // A read and the task's own report cross no user boundary. Nor
            // does winding down a session this attempt already owns: it is the
            // safe direction, it adds no external effect, and requiring a
            // fresh answer for it is exactly what leaves an orphan running.
            // It is still refusable — see `PolicyEngine::wind_down_gate`.
            Action::Read { .. } | Action::Report { .. } | Action::WindDown { .. } => false,
        }
    }
}

/// The prefixes a declared name may not start with, because each spells
/// another act's consent target. Reserved, not merely discouraged: a name that
/// collides is refused rather than quietly renamed or dropped.
pub const RESERVED_TARGET_PREFIXES: [&str; 4] = [
    DELIVER_TARGET_PREFIX,
    WIND_DOWN_TARGET_PREFIX,
    RELEASE_TARGET_PREFIX,
    CONFIRM_STOP_TARGET_PREFIX,
];

/// The offered names that start with a reserved prefix, in the order given.
fn reserved_names<'a>(names: impl Iterator<Item = &'a String>) -> Vec<String> {
    names
        .filter(|name| {
            RESERVED_TARGET_PREFIXES
                .iter()
                .any(|prefix| name.starts_with(prefix))
        })
        .cloned()
        .collect()
}

/// What a declaration did with the names it was given.
///
/// Returned rather than raised: `declare` is called from modules owned by
/// another role, and a `Result` there would force an edit in every one of
/// them. Ignoring this value is safe by construction — a declaration that
/// rejects anything declares *nothing*, so an unchecked caller gets a scope
/// that fails closed rather than one that is partly armed.
#[must_use]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Declaration {
    /// The names this declaration did not accept, in the order they were
    /// given. These are the caller's own words handed back to it — not a value
    /// from a request, which is why they may be named here while a [`Denial`]
    /// never echoes anything.
    pub rejected: Vec<String>,
}

impl Declaration {
    /// Whether everything offered was accepted and the declaration is in place.
    #[must_use]
    pub fn accepted(&self) -> bool {
        self.rejected.is_empty()
    }
}

/// The declared allowance for exactly one scope.
///
/// A grant is *declaration only*. C07-CH: an allow-list on its own never
/// establishes that isolation holds, so a grant alone can never produce a
/// permit — [`EnforcementProof`] is a separate, independent gate.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Grant {
    pub read_roots: BTreeSet<String>,
    pub write_roots: BTreeSet<String>,
    pub tools: BTreeSet<String>,
    pub hosts: BTreeSet<String>,
    pub outbox: Option<String>,
}

impl Grant {
    /// Whether the grant covers this exact action, by capability *and* target.
    ///
    /// Path containment is prefix-on-separator: a root covers itself and its
    /// descendants, and never a sibling that merely shares a name prefix.
    pub fn covers(&self, action: &Action) -> bool {
        match action {
            Action::Read { path } => under_any(&self.read_roots, path),
            Action::Write { path } => under_any(&self.write_roots, path),
            Action::Spawn { tool } => self.tools.contains(tool),
            // A tool set declares what may be *started*. Delivery is declared
            // separately, through `PolicyEngine::declare_delivery`, so a grant
            // for a spawn alone never authorises typing into the tool. The
            // `Grant` fields are unchanged, so every current caller compiles.
            Action::Deliver { .. } => false,
            // A wind-down is covered by its own declaration, which `withdraw`
            // deliberately does not clear: see
            // `PolicyEngine::declare_wind_down`.
            Action::WindDown { .. } => false,
            Action::Egress { host } => self.hosts.contains(host),
            Action::Report { outbox } => self.outbox.as_deref() == Some(outbox.as_str()),
        }
    }
}

/// Whether two identity strings name the same actor.
///
/// Surrounding Unicode whitespace is ignored and ASCII case is folded, because
/// `" SID "`, `"SID"` and `"sid"` are one worker wearing three hats. Nothing
/// else is normalised: no interior whitespace is collapsed, no punctuation is
/// stripped and no Unicode case mapping is applied, so two genuinely different
/// actors never become equal. Neither side is stored — this compares, it does
/// not rewrite.
///
/// Visible to sibling modules of this crate (`pub(crate)`) because the host
/// entry must apply the *same* comparison on its side; the behaviour is
/// unchanged by that.
///
/// Case folding is **ASCII only**, deliberately. Every identifier this crate
/// accepts — session ids, roles, hosts, tools, labels — comes from the closed
/// label alphabet of ASCII letters, digits, hyphen and underscore, so there is
/// no non-ASCII case pair to fold: a full Unicode mapping would add locale
/// surprises (Turkish dotless i, final sigma) without being able to equate any
/// identifier this crate would accept in the first place. If an identifier ever
/// becomes non-ASCII, this comparison must be revisited before that lands.
pub(crate) fn same_actor(left: &str, right: &str) -> bool {
    let left = left.trim();
    let right = right.trim();
    !left.is_empty() && left.eq_ignore_ascii_case(right)
}

fn under_any(roots: &BTreeSet<String>, path: &str) -> bool {
    roots.iter().any(|root| under(root, path))
}

/// `true` when `path` is `root` itself or a descendant of it.
fn under(root: &str, path: &str) -> bool {
    if path == root {
        return true;
    }
    let root = root.strip_suffix('/').unwrap_or(root);
    path.starts_with(root) && path.as_bytes().get(root.len()) == Some(&b'/')
}

/// Names a verifier that actually probed the boundary.
///
/// C07: evidence of real isolation must come from somewhere other than the
/// worker asking for the scope. The engine trusts a fixed set of verifier ids
/// and nothing else.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct VerifierId(pub String);

/// Evidence that the boundary for one scope was actually probed and held.
///
/// Fields are private and there is no public constructor: outside this module
/// a proof can only be obtained from [`verify_enforcement`], which in turn only
/// accepts a trusted [`EnforcementVerifier`]. C07 "no caller-asserted live
/// evidence" is therefore a type-level property, not a runtime convention — a
/// worker cannot hand-build the proof that unlocks its own scope.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnforcementProof {
    scope: Scope,
    platform: Platform,
    verified: BTreeSet<Capability>,
    verifier: VerifierId,
    /// Which probe this evidence came from. Opaque and private: a caller can
    /// neither read nor forge it, and it is what lets the engine tell "the
    /// evidence this permit was issued against" from "equivalent evidence".
    instance: ProofInstance,
    /// The single installation this evidence carries, shared by every clone.
    /// See [`AcceptanceToken`].
    acceptance: AcceptanceToken,
}

impl EnforcementProof {
    /// The scope this proof is bound to. A proof for another scope is useless.
    pub fn scope(&self) -> &Scope {
        &self.scope
    }

    /// Whether the probe actually covered this capability on this platform.
    pub fn covers(&self, capability: Capability) -> bool {
        // Per capability, per platform: a probe only covers what this platform
        // can enforce at all (plat1). Today that is still all-or-nothing per
        // platform, but the question asked is the right one.
        self.platform.enforces(capability) && self.verified.contains(&capability)
    }
}

/// A source of real enforcement evidence, independent of the requesting worker.
///
/// Implementors probe the host (deny probe, connect probe, …). In this module's
/// tests the implementor is a synthetic counter, never a real launch.
pub trait EnforcementVerifier {
    /// The verifier's identity, checked against the engine's trusted set.
    fn id(&self) -> VerifierId;

    /// The capabilities the verifier observed to be genuinely confined for
    /// `scope` on `platform`. An empty answer means "nothing is enforced here".
    fn probe(&self, scope: &Scope, platform: Platform) -> BTreeSet<Capability>;
}

/// Mints a proof from a verifier, or `None` when nothing is enforceable.
///
/// Returns `None` on an unsupported platform without consulting the verifier:
/// a probe that cannot fail is not evidence.
pub fn verify_enforcement(
    verifier: &dyn EnforcementVerifier,
    scope: &Scope,
    platform: Platform,
) -> Option<EnforcementProof> {
    if !platform.supported() {
        return None;
    }
    let verified = verifier.probe(scope, platform);
    if verified.is_empty() {
        return None;
    }
    Some(EnforcementProof {
        scope: scope.clone(),
        platform,
        verified,
        verifier: verifier.id(),
        instance: ProofInstance(next_identity()),
        acceptance: AcceptanceToken::new(),
    })
}

/// What a user decision is bound to: a change, the plan revision it was taken
/// against, and the exact target.
///
/// C08-B: if the target or the revision moves, the old decision does not
/// follow it. C08-X: the `change` component is what makes a refusal stick
/// across providers — a different tool for the same change is the same change.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct ConsentKey {
    pub change: String,
    pub revision: u64,
    pub target: String,
}

/// A decision's key *including the act it answers*.
///
/// The target alone cannot separate two acts: nothing constrains a tool name,
/// so a tool named with the delivery prefix has a spawn target byte-identical
/// to another tool's delivery target. The capability is therefore part of the
/// key structurally — no choice of tool name can make a decision for one act
/// readable as a decision for another, because the two live under different
/// keys whatever their strings are.
///
/// Entries recorded through [`ConsentLedger::record`] carry no act and are
/// matched only for the capabilities that existed before delivery did; a
/// delivery is answerable *only* through [`ConsentLedger::record_for`].
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct ActKey {
    pub capability: Capability,
    pub key: ConsentKey,
}

impl ActKey {
    /// The key for one action under a change and revision.
    #[must_use]
    pub fn for_action(action: &Action, change: &str, revision: u64) -> Self {
        Self {
            capability: action.capability(),
            key: ConsentKey {
                change: change.to_string(),
                revision,
                target: action.consent_target(),
            },
        }
    }
}

/// The state of one user decision.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConsentState {
    /// Asked, no answer yet. Not an approval: silence never approves.
    Pending,
    /// Granted by `approver`, who must not be the requesting worker.
    Approved { approver: String },
    /// Explicitly refused. Binds to the change, not to the target alone.
    Refused,
    /// Withdrawn after being granted. Stops new effects at once.
    Revoked,
}

/// The consent ledger for one task: decisions plus change-level refusals.
#[derive(Clone, Debug, Default)]
pub struct ConsentLedger {
    decisions: BTreeMap<ConsentKey, ConsentState>,
    /// Decisions that name the act they answer. A capability introduced after
    /// this change — delivery is the first — is answerable only here.
    acts: BTreeMap<ActKey, ConsentState>,
    /// Changes refused or revoked at least once, by `change` id alone, with
    /// the state that blocked them.
    blocked_changes: BTreeMap<String, ConsentState>,
}

impl ConsentLedger {
    pub fn new() -> Self {
        Self::default()
    }

    /// Records a decision. A refusal or revocation also blocks the whole
    /// change, so re-asking with a different provider cannot launder it.
    ///
    /// Duplicate answers converge on one decision: re-recording the state a key
    /// already holds changes nothing and is not an error.
    pub fn record(&mut self, key: ConsentKey, state: ConsentState) {
        if matches!(state, ConsentState::Refused | ConsentState::Revoked) {
            self.blocked_changes
                .insert(key.change.clone(), state.clone());
        }
        self.decisions.insert(key, state);
    }

    /// Records a decision that names the act it answers.
    ///
    /// **The only way the gates read a decision.** Since the act cut, every
    /// gate consults the act map alone (see [`ConsentLedger::state_for`]), so
    /// an answer recorded through [`ConsentLedger::record`] is record-keeping
    /// and nothing else: it answers no gate. The earlier claim here, that "both
    /// are honoured, so no caller has to migrate", was false from that cut on
    /// and is corrected rather than left standing — a caller still recording
    /// act-blind is recording something ineffective.
    /// A refusal or revocation recorded here blocks the whole change, exactly
    /// as [`ConsentLedger::record`] does — with one stated exception. A
    /// decision about winding a session down is a decision about *that* act
    /// only: refusing a cleanup must not stop the rest of the change, and
    /// revoking the rest of the change must not strand a live session. So a
    /// `ProcessStop` answer binds to its own act and to nothing else.
    pub fn record_for(&mut self, key: ActKey, state: ConsentState) {
        let change_wide = match key.capability {
            Capability::FilesystemRead
            | Capability::FilesystemWrite
            | Capability::ProcessTool
            | Capability::ProcessInput
            | Capability::Egress
            | Capability::Report => true,
            Capability::ProcessStop => false,
        };
        if change_wide && matches!(state, ConsentState::Refused | ConsentState::Revoked) {
            self.blocked_changes
                .insert(key.key.change.clone(), state.clone());
        }
        self.acts.insert(key, state);
    }

    /// The decision for an exact key, if one was ever taken.
    ///
    /// Act-blind: it answers about the target alone, exactly as before this
    /// change, so every decision recorded earlier is still found the same way.
    /// The gate uses [`ConsentLedger::state_for`].
    pub fn state(&self, key: &ConsentKey) -> Option<&ConsentState> {
        self.decisions.get(key)
    }

    /// The decision for one act, if one was ever taken.
    ///
    /// Only a decision that named this act answers it. There is no fallback:
    /// an act-blind record answers nothing, for any capability, in either
    /// direction. An approval for a write at `/x` therefore cannot answer a
    /// spawn of a tool named `/x`, and a spawn approval for `h` cannot answer
    /// an egress to host `h`.
    pub fn state_for(&self, key: &ActKey) -> Option<&ConsentState> {
        self.acts.get(key)
    }

    /// Whether this change was refused or revoked under any target/revision.
    pub fn change_blocked(&self, change: &str) -> bool {
        self.blocked_changes.contains_key(change)
    }

    /// The state that blocked this change, if any. A revocation reported as
    /// such is what lets a caller tell "never allowed" from "withdrawn".
    pub fn blocking_state(&self, change: &str) -> Option<&ConsentState> {
        self.blocked_changes.get(change)
    }

    /// `true` when the same change and target were decided against a
    /// *different* revision — a stale decision rather than an unasked one.
    pub fn decided_at_other_revision(&self, key: &ConsentKey) -> bool {
        self.decisions
            .keys()
            .chain(self.acts.keys().map(|a| &a.key))
            .any(|k| k.change == key.change && k.target == key.target && k.revision != key.revision)
    }
}

// `act_blind_decisions_count_for` was here. Every capability is act-aware as
// of this cut, so the function had only one answer left — `false` — and a
// predicate with one answer is a place for a future exception to hide. The
// act-blind map is now never consulted for an authorisation at all:
// `ConsentLedger::state` keeps it readable, and `record` keeps writing it so
// that a refusal or revocation still blocks its whole change.

/// Why a request was refused, and what is missing to satisfy it.
///
/// C07 "로그에는 승인 범위 식별과 원인만 기록한다": a denial names the gate
/// and the requirement, never a secret, a token or a request body.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Denial {
    /// No modelled enforcement on this host. C07-X: zero workers created.
    PlatformUnsupported,
    /// The product is specified for this platform and CI builds on it, but no
    /// enforcement mechanism is modelled for it yet, so there is no
    /// enforceable evidence to judge against. Named separately from
    /// [`Denial::PlatformUnsupported`] so "we have not decided about this OS"
    /// and "we support this OS and cannot enforce anything on it" are never
    /// the same answer. Zero workers either way.
    EnforcementNotModelledOnPlatform,
    /// No grant registered for the requesting scope, or the scope's four parts
    /// do not match the grant's. Unknown scope fails closed.
    UnknownScope,
    /// The proof presented belongs to a different scope.
    EnforcementScopeMismatch,
    /// The grant declares the capability but no verifier confirmed it holds.
    EnforcementUnverified,
    /// The proof was minted for a different host platform than the engine runs
    /// on. Enforcement evidence is platform-specific by construction — a
    /// seccomp probe says nothing about whether Seatbelt confines anything —
    /// so foreign evidence is refused outright rather than reinterpreted.
    EnforcementPlatformMismatch,
    /// The grant does not cover this capability/target at all.
    OutsideGrant,
    /// A worker tried to approve a scope it is itself requesting.
    SelfApproval,
    /// Consent was explicitly refused for this change.
    ConsentRefused,
    /// Consent was withdrawn. New effects stop; in-flight work is asked to
    /// stop safely rather than being widened or retried elsewhere.
    ConsentRevoked,
    /// A decision exists, but for an older revision or a different target.
    ConsentStale,
    /// An enforceable probe was asked of an engine that was never given an
    /// [`EnforcementBootstrap`]. Without an owned prober there is no
    /// enforceable path at all — and no way to supply one per call.
    EnforcementNotBootstrapped,
    /// A lifetime of zero, or one this engine cannot represent. A caller must
    /// state how long its probe may be relied on; no default is invented.
    InvalidLifetime,
    /// The evidence's lifetime has elapsed. Checked at install, at `evaluate`
    /// and again at `consume`, so a permit issued while the evidence was valid
    /// is still refused once it is not.
    EnforcementExpired,
    /// A diagnostic (legacy) install was attempted over valid enforceable
    /// evidence. Authority is never downgraded in place.
    EnforcementDowngrade,
    /// A strict caller was asked to act on diagnostic-only evidence. Legacy
    /// evidence records that a verifier once answered; it is not authority.
    EnforcementNotEnforceable,
    /// This evidence has already been installed once, here or elsewhere.
    /// Accepting a proof is one use of one probe, and a clone is the same
    /// evidence, so a retained copy cannot arm a scope a second time — not
    /// after a re-arm, not over newer evidence, and not at another engine.
    EnforcementAlreadyInstalled,
    /// This permit was already used once. Permits are single-use.
    PermitAlreadyUsed,
    /// The permit was issued under an authority that no longer exists: the
    /// scope was withdrawn and re-declared, the enforcement evidence it was
    /// issued against has been replaced, or the permit belongs to another
    /// engine entirely. Equivalent authority is not the same authority — work
    /// authorised under the old one stops rather than resuming under the new.
    AuthoritySuperseded,
    /// A wind-down was asked for without the facts it rests on having been
    /// observed at all. Silence is not ownership and not enforceability.
    WindDownUnobserved,
    /// The attempt does not own the session it asked to wind down, or the
    /// session could not be identified. Refused whatever consent exists.
    WindDownNotOwned,
    /// The engine's own leg of the stop rule failed: its record says this scope
    /// did not hold *enforceable* evidence when it declared this session, so it
    /// never had the authority to end it. Nothing the caller observes can
    /// supply this. A [`WindDownVerb::Release`] is never refused for it.
    WindDownUnenforceable,
    /// The caller's transport leg failed: the entry observed that the session
    /// does not answer now, so a stop would be sent into the dark. Distinct
    /// from [`Denial::WindDownUnenforceable`], which is the engine's own leg —
    /// conflating the two made one refusal stand for two unrelated causes.
    WindDownUnreachable,
    /// This scope declared no wind-down at all, or declared one that does not
    /// name this session. The engine checks its own record: a target it has
    /// nothing about is refused whatever facts the caller hands over.
    WindDownUndeclared,
    /// The declaration and the request name the same id and generation but
    /// different *creations*: a re-issued name, not the session that was
    /// declared. Refused before any consent is consulted, and distinct from
    /// [`Denial::WindDownNotOwned`] — the caller does own something, just not
    /// this.
    WindDownNotTheSameSession,
    /// No [`CreationWitness`] was re-stated for an act that needs one: the
    /// declaration recorded a creation, or the scope holds no current
    /// enforceable evidence and the record is all leg 1 has left. Not having
    /// stated one is its own answer, as with every other fact here, and it is
    /// not a mismatch.
    WindDownUnwitnessed,
}

/// A single-use authorisation to perform exactly one action in one scope.
///
/// Holding a permit is not performing the action: the engine never acts. The
/// `nonce` is what makes double-use detectable — see [`PolicyEngine::consume`].
///
/// Deliberately **not** `Clone`. Double use was already caught by the shared
/// [`SpendToken`] and the engine's nonce set, so a clone bought an attacker
/// nothing, but it invited a caller to keep a copy and made "single use" read
/// as a convention rather than as a property of the type. A permit is now a
/// value you hold once and hand on by move.
#[derive(Debug, PartialEq, Eq)]
pub struct Permit {
    scope: Scope,
    capability: Capability,
    target: String,
    /// The change the permit was issued under, carried so the consent gate can
    /// be re-run at consumption time.
    change: Option<String>,
    /// The plan revision the permit was issued against.
    revision: u64,
    nonce: u64,
    /// The authority this permit was issued under, so that re-running the
    /// gates cannot be satisfied by *equivalent* authority rebuilt since.
    ///
    /// `None` for a wind-down only: that act is authorised by a declaration
    /// that survives withdrawal and by facts that are re-checked on every use,
    /// so there may be no authority stamp left to bind to. Nothing else is ever
    /// issued without one.
    issued: Option<Authority>,
    /// The session, verb and facts a wind-down was issued against, carried so
    /// that spending it re-checks the same statement — and in particular the
    /// same verb — instead of inventing a fresh one. `None` for every other
    /// act. A release permit therefore re-admits as a release and can never be
    /// spent as a stop.
    wind_down: Option<WindDownRecord>,
    /// The engine that minted this permit, recorded on every permit including
    /// the ones with no [`Authority`] to stamp. A wind-down skips the authority
    /// comparison at spend, so without this a permit minted elsewhere would be
    /// accepted by any engine that happens to declare the same target.
    minted_by: EngineId,
    /// Single use. There are no clones to share it with: [`Permit`] has no
    /// `Clone`, no `Copy` and no serialisation, so the token is spent at most
    /// once because the permit itself exists at most once. See [`SpendToken`].
    token: SpendToken,
}

/// Exactly what one wind-down permit was issued for.
#[derive(Clone, Debug, PartialEq, Eq)]
struct WindDownRecord {
    session: SessionRef,
    verb: WindDownVerb,
    facts: WindDown,
}

/// The exact authority one permit was issued under: which engine, which
/// declaration generation of its scope, and which probe's evidence.
///
/// All three are opaque identities rather than configuration, so an engine or a
/// declaration that merely *looks* the same does not match.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Authority {
    engine: EngineId,
    generation: u64,
    proof: ProofInstance,
}

impl Permit {
    pub fn scope(&self) -> &Scope {
        &self.scope
    }
    pub fn capability(&self) -> Capability {
        self.capability
    }
    pub fn target(&self) -> &str {
        &self.target
    }

    /// Rebuilds the action this permit authorises, from its canonical
    /// capability and target. Used to re-run the gates on consumption.
    fn action(&self) -> Action {
        let target = self.target.clone();
        match self.capability {
            Capability::FilesystemRead => Action::Read { path: target },
            Capability::FilesystemWrite => Action::Write { path: target },
            Capability::ProcessTool => Action::Spawn { tool: target },
            Capability::ProcessInput => Action::Deliver { tool: target },
            Capability::ProcessStop => {
                // Issued for this session, this verb and these facts; re-judged
                // against exactly those. A permit with no record is impossible
                // (`evaluate` always writes one for this capability) and is
                // rebuilt as an unobserved stop, which refuses.
                let record = self.wind_down.clone().unwrap_or(WindDownRecord {
                    session: SessionRef::new(String::new(), 0),
                    verb: WindDownVerb::Stop,
                    facts: WindDown::default(),
                });
                Action::WindDown {
                    tool: target,
                    session: record.session,
                    verb: record.verb,
                    facts: record.facts,
                }
            }
            Capability::Egress => Action::Egress { host: target },
            Capability::Report => Action::Report { outbox: target },
        }
    }
}

/// The answer to one request.
///
/// Not `Clone`, because [`Permit`] is not: an answer that carries a permit is
/// as single-use as the permit inside it.
// The creation witness carried in a wind-down permit takes `Allow` past
// clippy's size-difference threshold (256 → 272 bytes), and the lint's own
// remedy — `Allow(Box<Permit>)` — is not available here: it is a public type,
// it would put an allocation on the answer of every single request, and it
// would hand out a `Box` of a type that deliberately has no `Clone` and no
// public constructor. A `Decision` is returned once and consumed at once; the
// size is paid on the stack for the length of one call. Named rather than
// inherited: this is the only suppression in the file.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    Allow(Permit),
    /// Asked, unanswered. C08: unrelated work continues — this blocks only
    /// this one request, never the task or any other scope.
    AwaitingApproval(ConsentKey),
    Deny(Denial),
}

/// One caller request: who is asking, what for, and under which change and
/// plan revision. The engine reads these fields and nothing ambient.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request {
    pub scope: Scope,
    pub action: Action,
    /// The change this action belongs to. Required for consent-bearing
    /// actions; a missing change on such an action is a stale consent, not an
    /// implicit approval.
    pub change: Option<String>,
    /// The plan revision the request is made against.
    pub revision: u64,
}

/// The policy engine. Owns grants, verified proofs, consent and permit use.
///
/// Pure in-memory state: no IO, no process, no network. The only clock is an
/// injected monotonic one, used solely to expire this engine's own evidence.
pub struct PolicyEngine {
    platform: Platform,
    trusted: BTreeSet<VerifierId>,
    grants: BTreeMap<Scope, Grant>,
    /// Per-scope delivery declarations. Separate from `grants` so that a tool
    /// set never silently authorises typing into the tool it may start.
    deliveries: BTreeMap<Scope, BTreeSet<String>>,
    /// Per-scope wind-down declarations: which sessions this scope created,
    /// by id and generation, and what the engine itself observed about the
    /// boundary when each was declared. Deliberately *not* cleared by
    /// [`PolicyEngine::withdraw`]: pulling a scope's authority must not take
    /// away its ability to end what it already started.
    wind_downs: BTreeMap<Scope, BTreeMap<SessionRef, DeclaredSession>>,
    /// What each (scope, session) was recorded as the **first** time it was
    /// ever declared, kept for the life of the engine and never removed.
    ///
    /// `wind_downs` alone made leg 1 write-once only while the declaration
    /// stood: declaring the empty set removes the record, so a diagnostic-only
    /// scope could declare (`false`), withdraw, arm itself and declare the same
    /// session again to reach `true` — the late manufacture of authority that
    /// [`PolicyEngine::declare_wind_down`] forbids, reached by withdrawing
    /// first. A withdrawal still removes the declaration (a wind-down against
    /// it is `WindDownUndeclared`); what it must not do is let the next
    /// declaration *re-measure* a session that already has an answer.
    wind_down_firsts: BTreeMap<Scope, BTreeMap<SessionRef, DeclaredSession>>,
    proofs: BTreeMap<Scope, Installed>,
    consent: ConsentLedger,
    used: BTreeSet<u64>,
    next_nonce: u64,
    /// This engine's opaque identity. A permit names its issuer, so one
    /// engine's permits are not spendable at another however identically that
    /// other is configured — and the per-engine nonce space cannot collide.
    engine: EngineId,
    /// Per-scope declaration generation, bumped on every `declare` and every
    /// `withdraw`. Re-arming a scope therefore leaves outstanding permits
    /// unmatchable instead of reviving them.
    generations: BTreeMap<Scope, u64>,
    /// Monotonic, injected. Never a wall clock; never consulted for anything
    /// but the expiry of evidence this engine installed itself.
    clock: Box<dyn MonotonicClock>,
    /// The latest time this engine has seen, so a clock that rolls backwards
    /// cannot resurrect evidence that has already expired.
    seen_ms: std::cell::Cell<u64>,
    /// Engine-owned enforcement authority, or `None` for an engine with no
    /// enforceable path at all.
    bootstrap: Option<EnforcementBootstrap>,
}

/// What the engine itself recorded about a session when it was declared.
///
/// Written once, at the session's **first** declaration, and never rewritten:
/// see [`PolicyEngine::declare_wind_down`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DeclaredSession {
    /// The scope was *armed* when this session was declared: it held accepted
    /// enforcement evidence for its then-current declaration generation. This
    /// is the half of enforceability the engine answers from its own state, and
    /// it keeps answering it after `withdraw` has dropped the evidence — which
    /// is the point: a session created under a boundary stays stoppable.
    armed_at_declaration: bool,
    /// Which creation this declaration was made about, when the caller stated
    /// one. `None` is an un-witnessed declaration, which a stop may only reach
    /// while the scope still holds current enforceable evidence.
    witness: Option<CreationWitness>,
}

/// One scope's installed evidence, with how it arrived and how long it lasts.
#[derive(Debug)]
struct Installed {
    proof: EnforcementProof,
    mode: EnforcementMode,
    /// The declaration generation current when it was installed. A later
    /// `declare` or `withdraw` moves the generation and so revokes this.
    generation: u64,
    /// `None` for legacy diagnostic evidence, which has no lifetime; `Some`
    /// for enforceable evidence, which always does.
    expires_ms: Option<u64>,
}

impl std::fmt::Debug for PolicyEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The clock is not printable and not interesting; everything else is.
        f.debug_struct("PolicyEngine")
            .field("platform", &self.platform)
            .field("trusted", &self.trusted)
            .field("grants", &self.grants)
            .field("proofs", &self.proofs)
            .field("consent", &self.consent)
            .field("used", &self.used)
            .field("next_nonce", &self.next_nonce)
            .field("engine", &self.engine)
            .field("generations", &self.generations)
            .field("bootstrap", &self.bootstrap)
            .finish_non_exhaustive()
    }
}

impl PolicyEngine {
    /// A new engine for `platform`, trusting exactly `trusted` verifiers.
    pub fn new(platform: Platform, trusted: impl IntoIterator<Item = VerifierId>) -> Self {
        Self {
            platform,
            trusted: trusted.into_iter().collect(),
            grants: BTreeMap::new(),
            deliveries: BTreeMap::new(),
            wind_downs: BTreeMap::new(),
            wind_down_firsts: BTreeMap::new(),
            proofs: BTreeMap::new(),
            consent: ConsentLedger::new(),
            used: BTreeSet::new(),
            next_nonce: 1,
            engine: EngineId(next_identity()),
            generations: BTreeMap::new(),
            clock: Box::new(SystemClock::new()),
            seen_ms: std::cell::Cell::new(0),
            bootstrap: None,
        }
    }

    /// Registers the declared allowance for one scope. Declaration only.
    /// Defence in depth, not the fix: a tool whose name would spell another
    /// act's consent target is dropped from the declaration. The collision is
    /// already closed structurally by [`ActKey`]; this merely keeps a
    /// misleading name out of the grant.
    pub fn declare(&mut self, scope: Scope, grant: Grant) -> Declaration {
        let rejected = reserved_names(grant.tools.iter());
        if !rejected.is_empty() {
            // Nothing is half-declared: a rejected name leaves the scope
            // exactly as it was, so a caller that ignores the report gets a
            // closed scope rather than a partly armed one.
            return Declaration { rejected };
        }
        self.bump(&scope);
        self.grants.insert(scope, grant);
        Declaration::default()
    }

    /// The grant currently declared for one scope, if any.
    pub fn grant_for(&self, scope: &Scope) -> Option<&Grant> {
        self.grants.get(scope)
    }

    /// Declares which already-running tools this scope may deliver input to.
    ///
    /// Separate from [`PolicyEngine::declare`] on purpose: `Grant.tools` says
    /// what may be *started*, and nothing in it ever authorises a delivery.
    /// Declaring delivery is a change of the scope's authority, so it bumps the
    /// generation exactly as `declare` does and no outstanding permit survives
    /// it. Calling it with an empty set withdraws delivery alone.
    pub fn declare_delivery(&mut self, scope: Scope, tools: BTreeSet<String>) -> Declaration {
        let rejected = reserved_names(tools.iter());
        if !rejected.is_empty() {
            return Declaration { rejected };
        }
        self.bump(&scope);
        if tools.is_empty() {
            self.deliveries.remove(&scope);
        } else {
            self.deliveries.insert(scope, tools);
        }
        Declaration::default()
    }

    /// The tools this scope may deliver input to, as declared.
    pub fn delivery_tools(&self, scope: &Scope) -> Option<&BTreeSet<String>> {
        self.deliveries.get(scope)
    }

    /// Declares which of this scope's sessions it may wind down.
    ///
    /// This is the one declaration [`PolicyEngine::withdraw`] does not clear,
    /// and the reason is the whole point of the act: an attempt whose authority
    /// has been pulled must still be able to stop the session it created, or
    /// withdrawing authority is precisely what leaves an orphan running.
    /// Stopping your own session is the safe direction — it ends an effect
    /// rather than starting one — so the authority to do it outlives the
    /// authority that created it.
    ///
    /// It is still revocable on its own: record a `Refused` or `Revoked` for
    /// the wind-down act (see [`ConsentLedger::record_for`]) and the gate
    /// refuses with that reason. And it never widens anything: the facts in
    /// [`WindDown`] must hold on every single request.
    ///
    /// Unlike `declare` and `declare_delivery` this does **not** bump the
    /// scope's generation. A wind-down permit is not bound to an authority
    /// stamp (there may be none left to bind to), so bumping would protect
    /// nothing here while invalidating every live permit of every other act.
    /// Calling it with an empty set withdraws the wind-down declaration alone.
    ///
    /// Each session is named by id *and* generation, and is meant to be
    /// declared **at creation**, because that is when the engine can see the
    /// boundary. What the engine records is its own answer to
    /// "is this scope armed in **enforceable** mode" at that moment, and that
    /// record is leg 1 of the stop rule, in place of the caller's word.
    /// Diagnostic evidence does not arm: it records that a trusted verifier
    /// once answered and binds no boundary, so a scope holding only that could
    /// never have enforced anything it started.
    ///
    /// Two consequences, stated rather than discovered:
    ///
    /// * A declaration made **after** [`PolicyEngine::withdraw`], or by a scope
    ///   that was never armed at all, records `armed_at_declaration: false`.
    ///   Such a session can still be
    ///   *released* — releasing destroys nothing — but a stop for it is refused
    ///   [`Denial::WindDownUnenforceable`]. Declaring late therefore cannot
    ///   manufacture the authority to stop.
    /// * A scope that started nothing declares nothing, and every wind-down
    ///   against it is refused [`Denial::WindDownUndeclared`]. An absent or
    ///   emptied declaration is a refusal, never an open door.
    /// * A session already declared keeps the record it was **first** declared
    ///   with. Re-declaring it is not an error and is not a re-measurement: the
    ///   flag says "armed when this session started", so a later declaration
    ///   can never raise it. Without that, a diagnostic-only scope could
    ///   declare (`false`), probe — which needs only a live grant — and declare
    ///   the same session again to reach `true`, which is precisely the late
    ///   manufacture of authority the paragraph above forbids.
    /// * **A withdrawal does not reopen that record.** Calling this with the
    ///   empty set removes the declaration, so a wind-down against the scope is
    ///   then refused [`Denial::WindDownUndeclared`] — but declaring the same
    ///   session again restores exactly what it was first recorded with, not a
    ///   fresh measurement. Otherwise write-once would hold only while the
    ///   declaration stood, and withdrawing first would be the way round it.
    ///   The memory is per (scope, session) and lasts the engine's life.
    ///
    /// Declared without a creation witness, which the port may not carry. See
    /// [`PolicyEngine::declare_wind_down_witnessed`] for the witnessed form,
    /// and [`CreationWitness`] for why an un-witnessed stop is reachable only
    /// while the scope still holds current enforceable evidence.
    pub fn declare_wind_down(&mut self, scope: Scope, sessions: BTreeSet<SessionRef>) {
        self.record_wind_down(scope, sessions.into_iter().map(|session| (session, None)));
    }

    /// Declares which sessions this scope may wind down, each with the
    /// [`CreationWitness`] its creation minted.
    ///
    /// Identical to [`PolicyEngine::declare_wind_down`] in every other
    /// respect, including that a session already declared keeps its first
    /// record — witness included. A second declaration therefore cannot
    /// re-point a declared name at a different creation.
    pub fn declare_wind_down_witnessed(
        &mut self,
        scope: Scope,
        sessions: BTreeMap<SessionRef, CreationWitness>,
    ) {
        self.record_wind_down(
            scope,
            sessions
                .into_iter()
                .map(|(session, witness)| (session, Some(witness))),
        );
    }

    /// The one writer of the declaration record, so both entry points record
    /// the same thing in the same order.
    fn record_wind_down(
        &mut self,
        scope: Scope,
        sessions: impl Iterator<Item = (SessionRef, Option<CreationWitness>)>,
    ) {
        let mut sessions = sessions.peekable();
        if sessions.peek().is_none() {
            self.wind_downs.remove(&scope);
            return;
        }
        // Enforceable mode, not merely *some* accepted evidence. Diagnostic
        // evidence records that a trusted verifier once answered; it binds no
        // boundary, so a scope holding only that never had the authority to end
        // anything. Accepting it here would leave the caller's own observation
        // as the only real requirement, which is one assertion wearing two hats.
        let armed_at_declaration =
            self.enforcement_mode(&scope) == Some(EnforcementMode::Enforceable);
        let firsts = self.wind_down_firsts.entry(scope.clone()).or_default();
        let entry = self.wind_downs.entry(scope).or_default();
        for (session, witness) in sessions {
            // First declaration wins, and "first" outlives a withdrawal: the
            // answer comes from `wind_down_firsts`, which records this moment
            // only when the pair has never been declared before. `insert`
            // against `wind_downs` would restate leg 1 at whatever this moment
            // happens to look like, and so would re-reading the scope after the
            // record had been emptied.
            let slot = firsts.entry(session.clone()).or_insert(DeclaredSession {
                armed_at_declaration,
                witness,
            });
            // pol12. Write-once is about the *pair*, and about never weakening
            // what was recorded — not about refusing to learn the witness.
            //
            // `None -> Some` re-points nothing: it names the creation the
            // declared session already was, and it strictly strengthens the
            // gate, because a witnessed record is compared against the stop's
            // own witness while an unwitnessed one is allowed on enforceable
            // evidence alone. Applying write-once to the field left the record
            // at `witness: None` forever, so `WindDownNotTheSameSession` could
            // never fire for that session and a re-issued session wearing its
            // name was stopped (Wave26bReview, Group 2, pol11).
            //
            // Once only, and in one direction: a witnessed record is never
            // weakened back to `None`, never replaced by a different witness,
            // and `armed_at_declaration` is untouched — the first declaration
            // still decides leg 1.
            if slot.witness.is_none() {
                if let Some(learned) = witness {
                    slot.witness = Some(learned);
                }
            }
            let first = *slot;
            // The live record is always the first record, witness included —
            // `or_insert` would have left an earlier unwitnessed copy standing
            // here even after the first record was strengthened above.
            entry.insert(session, first);
        }
    }

    /// The sessions this scope may wind down, as declared. Empty when the scope
    /// has no declaration at all.
    #[must_use]
    pub fn wind_down_sessions(&self, scope: &Scope) -> Vec<SessionRef> {
        self.wind_downs
            .get(scope)
            .map(|sessions| sessions.keys().cloned().collect())
            .unwrap_or_default()
    }

    /// Whether this scope's declaration names exactly this session.
    #[must_use]
    pub fn declares_wind_down(&self, scope: &Scope, session: &SessionRef) -> bool {
        self.wind_downs
            .get(scope)
            .is_some_and(|sessions| sessions.contains_key(session))
    }

    /// Advances a scope's declaration generation. Every change of a scope's
    /// authority goes through here, so no outstanding permit can survive one.
    fn bump(&mut self, scope: &Scope) {
        let next = self.generations.get(scope).map_or(1, |g| g + 1);
        self.generations.insert(scope.clone(), next);
    }

    /// The generation a permit issued *now* for `scope` would carry.
    fn generation(&self, scope: &Scope) -> u64 {
        self.generations.get(scope).copied().unwrap_or(0)
    }

    /// Mutable access to the consent ledger, for the approval module to record
    /// a user's answer.
    pub fn consent_mut(&mut self) -> &mut ConsentLedger {
        &mut self.consent
    }
}

impl PolicyEngine {
    /// Accepts externally verified enforcement evidence for one scope.
    ///
    /// Refuses a proof from an untrusted verifier, one minted for a different
    /// platform, or one bound to a different scope — so evidence can be relayed
    /// neither from a neighbouring attempt nor from another host.
    ///
    /// The platform check is not redundant with gate 1: gate 1 only rules out a
    /// host with *no* modelled boundary, and `verify_enforcement` only refuses
    /// to mint on such a host. Both leave the wrong *supported* platform
    /// admissible, and a probe of one mechanism is not evidence about another.
    pub fn accept_enforcement(&mut self, proof: EnforcementProof) -> Result<(), Denial> {
        if !self.trusted.contains(&proof.verifier) {
            return Err(Denial::EnforcementUnverified);
        }
        if proof.platform != self.platform {
            return Err(Denial::EnforcementPlatformMismatch);
        }
        if !self.grants.contains_key(&proof.scope) {
            return Err(Denial::UnknownScope);
        }
        // No downgrading: valid enforceable evidence is never replaced by a
        // legacy install, which would turn engine-owned, time-bounded
        // authority back into a relayed diagnostic claim.
        if self.valid(&proof.scope).map(|e| e.mode) == Some(EnforcementMode::Enforceable) {
            return Err(Denial::EnforcementDowngrade);
        }
        // Last, so a proof refused by any gate above is not spent by the
        // attempt: only an otherwise-acceptable installation takes the use.
        if !proof.acceptance.take() {
            return Err(Denial::EnforcementAlreadyInstalled);
        }
        let generation = self.generation(&proof.scope);
        self.proofs.insert(
            proof.scope.clone(),
            Installed {
                proof,
                // Legacy evidence is diagnostic: it records that some verifier
                // once answered, with no engine binding and no lifetime.
                mode: EnforcementMode::Diagnostic,
                generation,
                expires_ms: None,
            },
        );
        Ok(())
    }

    /// The scope's evidence if it is still good: present, installed under the
    /// current declaration generation, and not expired. Anything else is not
    /// evidence, and this is the only accessor the gates use.
    fn valid(&self, scope: &Scope) -> Option<&Installed> {
        let entry = self.proofs.get(scope)?;
        // Revocation on re-declaration applies to *enforceable* evidence: it is
        // bound to the grant generation it was probed under, so changing the
        // declaration retires it. Legacy diagnostic evidence keeps its original
        // semantics exactly — it survives a re-`declare` and is dropped by
        // `withdraw` — so no existing caller's behaviour moves.
        if entry.mode == EnforcementMode::Enforceable && entry.generation != self.generation(scope)
        {
            return None;
        }
        match entry.expires_ms {
            Some(expiry) if self.now_ms() >= expiry => None,
            _ => Some(entry),
        }
    }

    /// `true` when the scope has evidence that is present and current but whose
    /// lifetime has elapsed — the one case that is reported as expiry rather
    /// than as "unverified".
    fn expired(&self, scope: &Scope) -> bool {
        self.proofs
            .get(scope)
            .filter(|e| {
                e.mode != EnforcementMode::Enforceable || e.generation == self.generation(scope)
            })
            .and_then(|e| e.expires_ms)
            .is_some_and(|expiry| self.now_ms() >= expiry)
    }

    /// Withdraws a scope's authority: the grant and its proof are dropped, so
    /// every later request and every outstanding permit for that scope fails
    /// closed at the next gate. Other scopes are untouched — withdrawal stops
    /// this scope's new work, it is not a global halt.
    pub fn withdraw(&mut self, scope: &Scope) {
        self.bump(scope);
        self.grants.remove(scope);
        self.deliveries.remove(scope);
        self.proofs.remove(scope);
        // `wind_downs` is intentionally left standing: see
        // `PolicyEngine::declare_wind_down`.
    }

    /// Evaluates one request through the whole gate chain and, when every gate
    /// passes, issues a single-use [`Permit`].
    ///
    /// Gate order, matching the characterised order of `prepareWorkerSandbox`
    /// and then adding the two gates that guard has no contract for:
    ///
    /// 1. platform support — a boundary we cannot enforce is refused first;
    /// 2. scope binding — an unknown task/role/sid/attempt fails closed;
    /// 3. grant membership — canonical capability *and* exact target;
    /// 4. externally verified enforcement for this same scope;
    /// 5. user consent bound to change, revision and target.
    ///
    /// Nothing is performed here and no state is mutated on a denial.
    pub fn evaluate(&mut self, request: &Request) -> Decision {
        match self.admit(request) {
            Some(refusal) => refusal,
            None => {
                let nonce = self.next_nonce;
                self.next_nonce += 1;
                // `admit` passing means a proof for this scope is present, so
                // the authority is fully determined here. Recorded on the
                // permit, not re-derived at consumption time.
                let wind_down = match &request.action {
                    Action::WindDown {
                        session,
                        verb,
                        facts,
                        ..
                    } => Some(WindDownRecord {
                        session: session.clone(),
                        verb: *verb,
                        facts: *facts,
                    }),
                    _ => None,
                };
                let issued = match self.authority(&request.scope) {
                    Some(authority) => Some(authority),
                    // A wind-down is the one act with no authority to stamp:
                    // its declaration outlives withdrawal by design.
                    None if wind_down.is_some() => None,
                    None => {
                        // Unreachable while `admit` requires a proof; fail
                        // closed rather than issue an unstamped permit.
                        return Decision::Deny(Denial::EnforcementUnverified);
                    }
                };
                Decision::Allow(Permit {
                    scope: request.scope.clone(),
                    capability: request.action.capability(),
                    target: request.action.target().to_string(),
                    change: request.change.clone(),
                    revision: request.revision,
                    nonce,
                    issued,
                    wind_down,
                    minted_by: self.engine,
                    token: SpendToken::new(),
                })
            }
        }
    }

    /// The gate chain itself. `None` means every gate passed; `Some` carries
    /// the refusal — a denial, or a request that is still awaiting approval.
    fn admit(&self, request: &Request) -> Option<Decision> {
        let deny = |d: Denial| Some(Decision::Deny(d));
        if !self.platform.supported() {
            // By name: Windows answers that nothing is enforceable there, an
            // undecided OS answers that it is undecided (plat1).
            return deny(self.platform.unenforceable_denial());
        }
        // A wind-down is judged on its own declaration and its own facts. It
        // deliberately does not pass through the grant, proof and expiry gates:
        // every one of them is cleared by `withdraw`, and a withdrawal must not
        // be what strands a live session.
        if let Action::WindDown {
            session,
            verb,
            facts,
            ..
        } = &request.action
        {
            return self.wind_down_gate(request, session, *verb, facts);
        }
        let Some(grant) = self.grants.get(&request.scope) else {
            return deny(Denial::UnknownScope);
        };
        // A delivery is covered by its own declaration, never by the tool set:
        // `Grant::covers` answers `false` for it by design.
        let covered = match &request.action {
            Action::Deliver { tool } => self
                .deliveries
                .get(&request.scope)
                .is_some_and(|tools| tools.contains(tool)),
            other => grant.covers(other),
        };
        if !covered {
            return deny(Denial::OutsideGrant);
        }
        let capability = request.action.capability();
        // Expiry is a gate of its own, reported as expiry rather than as
        // "unverified": the difference between "nothing was ever verified" and
        // "what was verified is no longer current" matters to a caller.
        if self.expired(&request.scope) {
            return deny(Denial::EnforcementExpired);
        }
        match self.valid(&request.scope) {
            None => return deny(Denial::EnforcementUnverified),
            Some(entry) if entry.proof.scope != request.scope => {
                return deny(Denial::EnforcementScopeMismatch)
            }
            Some(entry) if !entry.proof.covers(capability) => {
                return deny(Denial::EnforcementUnverified)
            }
            Some(_) => {}
        }
        if request.action.needs_consent() {
            return self.consent_gate(request);
        }
        None
    }

    /// The wind-down gate. In this order: does *this engine's own record* name
    /// this session for this scope, were the facts this verb rests on observed
    /// at all, do they hold, is the stop enforceable (stop only), and has this
    /// very act been refused or revoked.
    ///
    /// Three things are deliberately not the caller's to say:
    ///
    /// * **The target.** Membership of the scope's declaration is checked here,
    ///   against ids and generations the engine recorded itself. A session that
    ///   is not in it is refused however the caller describes it.
    /// * **The verb.** `Release` and `Stop` are different acts with different
    ///   requirements and different consent targets. The act names which; the
    ///   entry does not get to decide what the policy permits.
    /// * **Leg 1 of the stop rule.** Whether the scope held enforceable
    ///   evidence when the session was declared is the engine's own record, and
    ///   it survives `withdraw`. Only "does the session answer now" is left to
    ///   the caller, because only the caller can see it.
    ///
    /// Ownership is required *twice over*: the engine's declaration must name
    /// the session, and the caller must separately observe that it still owns
    /// it. Either one missing refuses.
    ///
    /// **The stop rule, in full — three legs, each required and each refusable
    /// on its own.** Ending the scope's own declared session does *not* require
    /// a current enforcement proof: a scope that lost its proof must still be
    /// able to end what it started. What it requires is
    ///
    /// 1. the engine's own record of this session, made while the scope held
    ///    **enforceable-mode** evidence ([`Denial::WindDownUnenforceable`] when
    ///    it is absent — diagnostic evidence is not this leg);
    /// 2. ownership observed **now**, by the caller
    ///    ([`Denial::WindDownNotOwned`]);
    /// 3. the session observed reachable **now**, by the caller
    ///    ([`Denial::WindDownUnreachable`]) — a transport fact, see
    ///    [`WindDown::session_reachable`].
    ///
    /// Leg 1 is the engine's and is never taken from the caller; legs 2 and 3
    /// are the caller's because nothing else can see them. Not-observed on
    /// either caller leg refuses before both negatives. A release requires leg
    /// 1's *declaration* and leg 2 only.
    ///
    ///
    /// No fresh approval is required and none is waited for.
    fn wind_down_gate(
        &self,
        request: &Request,
        session: &SessionRef,
        verb: WindDownVerb,
        facts: &WindDown,
    ) -> Option<Decision> {
        let deny = |d: Denial| Some(Decision::Deny(d));
        let Some(declared) = self
            .wind_downs
            .get(&request.scope)
            .and_then(|sessions| sessions.get(session))
        else {
            return deny(Denial::WindDownUndeclared);
        };
        // Not having looked is its own answer, and it is not a yes. Reported
        // before either negative, so a caller learns it never probed rather
        // than believing the session is someone else's. Only the facts this
        // verb actually rests on are required: a release never consults
        // `session_reachable`, so an unobserved one does not refuse it.
        let unobserved = facts.owns_session == Fact::NotObserved
            || (verb == WindDownVerb::Stop && facts.session_reachable == Fact::NotObserved);
        if unobserved {
            return deny(Denial::WindDownUnobserved);
        }
        // An unowned session is refused whatever consent says: this is checked
        // before the ledger is consulted at all.
        if facts.owns_session == Fact::ObservedFalse {
            return deny(Denial::WindDownNotOwned);
        }
        // The two remaining legs, each refusable on its own and each naming its
        // own cause. Leg 1 is required by everything that ends or settles a
        // session; leg 3 by a stop alone, because a confirm-stop transmits
        // nothing. A release consults neither: it destroys nothing, so refusing
        // it on a lost proof or on a session that has gone quiet would only
        // leave a viewer nobody can put down.
        if verb != WindDownVerb::Release && !declared.armed_at_declaration {
            return deny(Denial::WindDownUnenforceable);
        }
        if verb == WindDownVerb::Stop && facts.session_reachable != Fact::ObservedTrue {
            return deny(Denial::WindDownUnreachable);
        }
        // Which creation this is — asked last of the legs, so a scope that
        // never had the authority at all still learns *that* rather than being
        // told about a witness it would never have been able to use. Checked
        // for everything that ends or settles a session, and never for a
        // release: a release drops a viewer, so landing one on a re-issued name
        // destroys nothing. Still before consent, as with ownership.
        if verb != WindDownVerb::Release {
            match (declared.witness, facts.creation_witness) {
                (Some(declared_at), Some(stated)) if declared_at != stated => {
                    return deny(Denial::WindDownNotTheSameSession);
                }
                (Some(_), None) => return deny(Denial::WindDownUnwitnessed),
                (Some(_), Some(_)) => {}
                // Nothing recorded at creation: the port did not carry one.
                // That is tolerable only while the scope still holds current
                // enforceable evidence, which is a live boundary around this
                // very session. Once leg 1 rests on the record alone, the
                // witness is the only thing left that would notice a re-issue.
                (None, _) => {
                    if self.enforcement_mode(&request.scope) != Some(EnforcementMode::Enforceable) {
                        return deny(Denial::WindDownUnwitnessed);
                    }
                }
            }
        }

        // A decision recorded against the wind-down act itself still binds. The
        // change-wide block is not consulted: revoking the authority that
        // started the work is not a refusal of the cleanup. Every variant is
        // named — no default arm, no wildcard.
        let Some(change) = request.change.clone() else {
            // Nothing to bind a refusal to, and none is required: a wind-down
            // with no change id is still a wind-down of something owned.
            return None;
        };
        let act = ActKey {
            capability: Capability::ProcessStop,
            key: ConsentKey {
                change,
                revision: request.revision,
                target: request.action.consent_target(),
            },
        };
        match self.consent.state_for(&act) {
            Some(ConsentState::Refused) => deny(Denial::ConsentRefused),
            Some(ConsentState::Revoked) => deny(Denial::ConsentRevoked),
            // Approved is a yes that was not needed; Pending is an unanswered
            // question that does not block ending one's own session; no record
            // at all is the ordinary case.
            Some(ConsentState::Approved { .. }) | Some(ConsentState::Pending) | None => None,
        }
    }

    /// Gate 5. A consent-bearing action needs a live, non-self approval bound
    /// to this exact change, revision and target.
    fn consent_gate(&self, request: &Request) -> Option<Decision> {
        let deny = |d: Denial| Some(Decision::Deny(d));
        // A delivery binds to its own consent target; every other action binds
        // to exactly the target it always did.
        let target = request.action.consent_target();
        // No change id at all: there is nothing a decision could bind to.
        let Some(change) = request.change.clone() else {
            return deny(Denial::ConsentStale);
        };
        // A refusal or revocation binds to the change, so neither another
        // provider nor another target for the same change can proceed.
        if let Some(blocked) = self.consent.blocking_state(&change) {
            return deny(match blocked {
                ConsentState::Revoked => Denial::ConsentRevoked,
                _ => Denial::ConsentRefused,
            });
        }
        let key = ConsentKey {
            change: change.clone(),
            revision: request.revision,
            target,
        };
        // The act is part of the key, so a decision for another act is not
        // readable here however its target string was spelled.
        let act = ActKey {
            capability: request.action.capability(),
            key: key.clone(),
        };
        match self.consent.state_for(&act) {
            Some(ConsentState::Approved { approver }) => {
                // No self-approval: the worker asking cannot be the approver.
                //
                // Compared after trimming Unicode whitespace and folding ASCII
                // case, so padding or a different case does not defeat the
                // gate. This only ever refuses more: two actors that differ by
                // anything other than surrounding whitespace or letter case
                // are still two actors, and no stored identity is rewritten.
                //
                // A blank approver is nobody, and nobody approves nothing.
                if approver.trim().is_empty()
                    || same_actor(approver, &request.scope.sid)
                    || same_actor(approver, &request.scope.role)
                {
                    return deny(Denial::SelfApproval);
                }
                None
            }
            Some(ConsentState::Refused) => deny(Denial::ConsentRefused),
            Some(ConsentState::Revoked) => deny(Denial::ConsentRevoked),
            // Asked and unanswered, or never asked at this revision. A
            // decision taken against another revision of the same change and
            // target is stale: it must be re-asked, not carried forward.
            Some(ConsentState::Pending) | None => {
                if self.consent.decided_at_other_revision(&key) {
                    deny(Denial::ConsentStale)
                } else {
                    Some(Decision::AwaitingApproval(key))
                }
            }
        }
    }

    /// Spends a permit. The gates are re-run first, so a withdrawal or
    /// revocation between issue and use stops the effect here rather than
    /// relying on the caller to re-ask. A permit spends exactly once.
    pub fn consume(&mut self, permit: &Permit) -> Result<(), Denial> {
        // The permit's own single-use state first. Checked before anything
        // engine-local so that a spent permit reads as spent *everywhere*,
        // including at an engine that never issued it; the nonce set below
        // remains as this engine's own record.
        if permit.token.spent() || self.used.contains(&permit.nonce) {
            return Err(Denial::PermitAlreadyUsed);
        }
        let request = Request {
            scope: permit.scope.clone(),
            action: permit.action(),
            change: permit.change.clone(),
            revision: permit.revision,
        };
        match self.admit(&request) {
            Some(Decision::Deny(reason)) => return Err(reason),
            Some(Decision::AwaitingApproval(_)) => return Err(Denial::ConsentStale),
            Some(Decision::Allow(_)) | None => {}
        }
        // Every gate passed — but possibly under authority that was rebuilt
        // since. The permit must have been issued by *this* engine, under the
        // scope's *current* declaration generation, against the *same* probe's
        // evidence. Nothing here is configuration, so equivalent authority at
        // another engine or after a re-arm does not match.
        // A wind-down carries no authority stamp and is not compared against
        // one: `admit` has just re-checked its declaration and its facts, which
        // is the whole of its authority. It does carry the identity of the
        // engine that minted it, and that is compared, so skipping the
        // authority comparison does not also drop the cross-engine check.
        if permit.capability == Capability::ProcessStop {
            if permit.minted_by != self.engine {
                return Err(Denial::AuthoritySuperseded);
            }
        } else if permit.issued != self.authority(&permit.scope) {
            return Err(Denial::AuthoritySuperseded);
        }
        if !permit.token.spend() {
            // Raced with another spend of the same permit.
            return Err(Denial::PermitAlreadyUsed);
        }
        self.used.insert(permit.nonce);
        Ok(())
    }

    /// The authority a permit for `scope` would be issued under right now, or
    /// `None` when the scope currently has no accepted evidence at all.
    fn authority(&self, scope: &Scope) -> Option<Authority> {
        Some(Authority {
            engine: self.engine,
            generation: self.generation(scope),
            proof: self.valid(scope)?.proof.instance,
        })
    }
}

// ── Enforceable authority: engine-owned, time-bounded, revocable ───────────
//
// The legacy path above (`verify_enforcement` + `accept_enforcement`) is kept
// exactly as it was, signatures included, and is **diagnostic only**: it
// records that some trusted verifier once answered, with no engine binding and
// no lifetime. What follows is the enforceable path, where the engine does the
// probing itself. See `PolicyApi.md`.

/// An explicit, caller-supplied, non-zero lifetime for one probe's evidence.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Lifetime(u64);

impl Lifetime {
    pub fn from_millis(ms: u64) -> Result<Lifetime, Denial> {
        if ms == 0 {
            return Err(Denial::InvalidLifetime);
        }
        Ok(Lifetime(ms))
    }

    pub fn as_millis(&self) -> u64 {
        self.0
    }
}

/// A monotonic millisecond clock. Injectable so tests are deterministic and
/// never sleep; never a wall clock.
pub trait MonotonicClock {
    fn now_ms(&self) -> u64;
}

/// The default clock: `std::time::Instant`, monotonic by construction.
pub struct SystemClock {
    start: std::time::Instant,
}

impl SystemClock {
    pub fn new() -> Self {
        Self {
            start: std::time::Instant::now(),
        }
    }
}

impl Default for SystemClock {
    fn default() -> Self {
        Self::new()
    }
}

impl MonotonicClock for SystemClock {
    fn now_ms(&self) -> u64 {
        self.start.elapsed().as_millis() as u64
    }
}

/// The opaque, engine-minted origin of one enforcement bootstrap. Not derived
/// from anything the verifier supplies, so it cannot be claimed by saying the
/// right words.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct VerifierOrigin(u64);

/// Engine-owned enforcement authority, fixed before any caller use.
///
/// The prober is *owned*, not passed per call, which is what makes same-id
/// substitution inexpressible rather than merely detected: there is no
/// parameter through which a caller could offer a different object. The
/// prober's id and an opaque origin are pinned here, once, and every later
/// probe must still match the pinned id.
pub struct EnforcementBootstrap {
    verifier: Box<dyn EnforcementVerifier>,
    pinned_id: VerifierId,
    origin: VerifierOrigin,
    max_lifetime: Lifetime,
}

impl EnforcementBootstrap {
    /// Takes ownership of the prober and states the longest lifetime any
    /// evidence from it may be relied on.
    pub fn new(verifier: Box<dyn EnforcementVerifier>, max_lifetime: Lifetime) -> Self {
        let pinned_id = verifier.id();
        Self {
            verifier,
            pinned_id,
            origin: VerifierOrigin(next_identity()),
            max_lifetime,
        }
    }

    pub fn origin(&self) -> VerifierOrigin {
        self.origin
    }

    pub fn max_lifetime(&self) -> Lifetime {
        self.max_lifetime
    }
}

impl std::fmt::Debug for EnforcementBootstrap {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EnforcementBootstrap")
            .field("pinned_id", &self.pinned_id)
            .field("origin", &self.origin)
            .field("max_lifetime", &self.max_lifetime)
            .finish_non_exhaustive()
    }
}

/// Whether a scope's evidence is legacy diagnostic or enforceable authority.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EnforcementMode {
    Diagnostic,
    Enforceable,
}

/// Informational result of an engine-owned probe. Carries no authority and
/// cannot be installed anywhere.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProofReceipt {
    scope: Scope,
    expires_at_ms: u64,
    capabilities: BTreeSet<Capability>,
}

impl ProofReceipt {
    pub fn scope(&self) -> &Scope {
        &self.scope
    }
    pub fn expires_at_ms(&self) -> u64 {
        self.expires_at_ms
    }
    pub fn capabilities(&self) -> &BTreeSet<Capability> {
        &self.capabilities
    }
}

/// A strict caller for one scope. Every answer requires enforceable,
/// unexpired, current-generation evidence.
pub struct StrictScope<'a> {
    engine: &'a mut PolicyEngine,
    scope: Scope,
}

impl StrictScope<'_> {
    pub fn scope(&self) -> &Scope {
        &self.scope
    }

    /// Evaluates a request for this scope only, and only while the scope's
    /// enforceable evidence is still valid.
    pub fn evaluate(&mut self, request: &Request) -> Decision {
        if request.scope != self.scope {
            // A strict caller is bound to its own scope: it is not a general
            // entry point that happens to be reachable through one.
            return Decision::Deny(Denial::UnknownScope);
        }
        // A wind-down is the one act this gate does not apply to: it is exactly
        // the act that must still work once the evidence is gone. Everything
        // else riding the strict path is unaffected.
        if !matches!(request.action, Action::WindDown { .. }) {
            if let Some(refusal) = self.still_enforceable() {
                return Decision::Deny(refusal);
            }
        }
        self.engine.evaluate(request)
    }

    /// Spends a permit for this scope, re-checking enforceability first: the
    /// evidence may have expired or been revoked since the permit was issued.
    pub fn consume(&mut self, permit: &Permit) -> Result<(), Denial> {
        if permit.scope != self.scope {
            return Err(Denial::UnknownScope);
        }
        // Same exemption as `evaluate`, and for the same reason: a wind-down
        // permit must be spendable after the evidence it was issued beside has
        // gone. Its own gate re-runs inside `consume`.
        if permit.capability != Capability::ProcessStop {
            if let Some(refusal) = self.still_enforceable() {
                return Err(refusal);
            }
        }
        self.engine.consume(permit)
    }

    /// `None` while the scope still has valid enforceable evidence; otherwise
    /// the typed reason it does not.
    fn still_enforceable(&self) -> Option<Denial> {
        match self.engine.enforcement_mode(&self.scope) {
            Some(EnforcementMode::Enforceable) => None,
            Some(EnforcementMode::Diagnostic) => Some(Denial::EnforcementNotEnforceable),
            None if self.engine.expired(&self.scope) => Some(Denial::EnforcementExpired),
            None => Some(Denial::EnforcementUnverified),
        }
    }
}

impl PolicyEngine {
    /// The same engine with an injected monotonic clock. Deterministic tests
    /// use this; `new` is exactly this with [`SystemClock`].
    pub fn with_clock(
        platform: Platform,
        trusted: impl IntoIterator<Item = VerifierId>,
        clock: Box<dyn MonotonicClock>,
    ) -> Self {
        let mut engine = Self::new(platform, trusted);
        engine.clock = clock;
        engine
    }

    /// The trusted bootstrap constructor: the engine owns the prober and the
    /// lifetime ceiling from here on, both fixed before any caller use.
    ///
    /// Trust boundary: the bootstrap is trusted because the process that built
    /// this engine chose it. That stops a *caller* substituting a prober later;
    /// it is no defence against hostile code already running in this process,
    /// which can build its own engine. In-process code is inside the boundary.
    pub fn with_enforcement(
        platform: Platform,
        trusted: impl IntoIterator<Item = VerifierId>,
        clock: Box<dyn MonotonicClock>,
        bootstrap: EnforcementBootstrap,
    ) -> Self {
        let mut engine = Self::with_clock(platform, trusted, clock);
        engine.bootstrap = Some(bootstrap);
        engine
    }

    /// Engine-owned, synchronous probe and install: the only way to obtain
    /// enforceable authority.
    ///
    /// The engine checks the scope is declared and the verifier is trusted
    /// *before* probing, probes once, builds the proof itself and installs it
    /// bound to this engine, this scope and the scope's current declaration
    /// generation, expiring `lifetime` from the moment it started. The
    /// applicant never holds the proof and never supplies the mint time —
    /// there is no parameter through which it could.
    /// Engine-owned, synchronous probe and install: the only way to obtain
    /// enforceable authority.
    ///
    /// There is **no verifier parameter**: the engine probes with the prober it
    /// was bootstrapped with. The prober's identity is the object the engine
    /// owns, not a string it claims, and the id pinned at bootstrap is
    /// re-checked here — a prober that answers a different id later installs
    /// nothing. The applicant never holds the proof and never supplies the mint
    /// time.
    ///
    /// The lifetime is narrowed to the ceiling fixed at bootstrap, so a caller
    /// can ask for less time than the bootstrap allows but never for more.
    ///
    /// A probe that finds nothing confined **retires the scope's *enforceable*
    /// evidence** and moves its generation: a failed renewal is not "keep what
    /// we had", and no permit issued under that evidence revives.
    ///
    /// Legacy **diagnostic** evidence is deliberately untouched by that
    /// retirement (Pol2.md): a legacy install has its own semantics, which this
    /// change preserves, and ordinary `evaluate` accepts diagnostic evidence by
    /// design. So with legacy evidence present a failed probe refuses *this*
    /// call and leaves the legacy path exactly as it was — strict callers are
    /// still refused diagnostic evidence outright
    /// ([`Denial::EnforcementNotEnforceable`]), which is where the guarantee
    /// lives. Characterised by
    /// `a_failed_probe_leaves_legacy_diagnostic_evidence_as_it_was`.
    pub fn probe_enforcement(
        &mut self,
        scope: &Scope,
        lifetime: Lifetime,
    ) -> Result<ProofReceipt, Denial> {
        if self.bootstrap.is_none() {
            return Err(Denial::EnforcementNotBootstrapped);
        }
        if !self.platform.supported() {
            return Err(self.platform.unenforceable_denial());
        }
        if !self.grants.contains_key(scope) {
            return Err(Denial::UnknownScope);
        }
        let platform = self.platform;
        let issued = self.now_ms();
        let bootstrap = self.bootstrap.as_ref().expect("checked above");
        let ceiling = bootstrap.max_lifetime.as_millis();
        let granted = lifetime.as_millis().min(ceiling);
        let Some(expires_ms) = issued.checked_add(granted) else {
            return Err(Denial::InvalidLifetime);
        };
        // The trusted allow-set, before anything is asked of the prober.
        //
        // W4c: owning the prober answers "is this the object we bootstrapped?",
        // not "is this prober one we were told to trust". Both are required on
        // every enforceable path. An engine told to trust one id must not mint
        // authority from a bootstrap prober claiming another, and an empty
        // trusted list trusts nobody — there is no fallback and no revival.
        // Nothing is probed and no receipt is produced in either case.
        //
        // Existing evidence is deliberately *not* retired here: a bootstrap is
        // fixed at construction, so an untrusted one can never have installed
        // anything, and any evidence present is legacy diagnostic evidence
        // whose semantics are preserved.
        if self.trusted.is_empty() || !self.trusted.contains(&bootstrap.pinned_id) {
            return Err(Denial::EnforcementUnverified);
        }
        // The pinned identity is re-checked before the probe is trusted: a
        // prober that changes its id across calls is not the one bootstrapped.
        if bootstrap.verifier.id() != bootstrap.pinned_id {
            self.retire(scope);
            return Err(Denial::EnforcementUnverified);
        }
        let verified = bootstrap.verifier.probe(scope, platform);
        if bootstrap.verifier.id() != bootstrap.pinned_id {
            // Checked again afterwards: the id must not have moved during the
            // probe either, since that is the value a proof would be stamped
            // with.
            self.retire(scope);
            return Err(Denial::EnforcementUnverified);
        }
        if verified.is_empty() {
            // Nothing is confined here any more. Whatever said otherwise is
            // retired with it.
            self.retire(scope);
            return Err(Denial::EnforcementUnverified);
        }
        if self.now_ms() >= expires_ms {
            // The probe outlasted the lifetime it would have been installed
            // under: the evidence is stale before it is evidence.
            self.retire(scope);
            return Err(Denial::EnforcementExpired);
        }
        let verifier_id = self
            .bootstrap
            .as_ref()
            .expect("checked above")
            .pinned_id
            .clone();
        let proof = EnforcementProof {
            scope: scope.clone(),
            platform,
            verified: verified.clone(),
            verifier: verifier_id,
            instance: ProofInstance(next_identity()),
            acceptance: AcceptanceToken::new(),
        };
        if !proof.acceptance.take() {
            return Err(Denial::EnforcementAlreadyInstalled);
        }
        let generation = self.generation(scope);
        self.proofs.insert(
            scope.clone(),
            Installed {
                proof,
                mode: EnforcementMode::Enforceable,
                generation,
                expires_ms: Some(expires_ms),
            },
        );
        Ok(ProofReceipt {
            scope: scope.clone(),
            expires_at_ms: expires_ms,
            capabilities: verified,
        })
    }

    /// Drops a scope's **enforceable** evidence and moves its generation, so
    /// that no outstanding permit issued under it can revive.
    ///
    /// Diagnostic evidence is left alone, by design: its semantics are the
    /// legacy ones and no existing caller's behaviour moves. The asymmetry is
    /// intentional — see the note on [`PolicyEngine::probe_enforcement`].
    fn retire(&mut self, scope: &Scope) {
        if self.proofs.get(scope).map(|e| e.mode) == Some(EnforcementMode::Enforceable) {
            self.proofs.remove(scope);
            self.bump(scope);
        }
    }

    /// The current time, never earlier than the latest this engine has already
    /// seen. A clock that rolls backwards cannot un-expire anything.
    fn now_ms(&self) -> u64 {
        let seen = self.seen_ms.get().max(self.clock.now_ms());
        self.seen_ms.set(seen);
        seen
    }

    /// Which mode the scope's *currently valid* evidence is in. `None` when
    /// there is none, when it has expired, or when a re-declaration or a
    /// withdrawal has revoked it.
    pub fn enforcement_mode(&self, scope: &Scope) -> Option<EnforcementMode> {
        self.valid(scope).map(|entry| entry.mode)
    }

    /// A strict caller for one scope, or `None` when the scope has no valid
    /// *enforceable* evidence. Diagnostic evidence never yields one.
    pub fn strict(&mut self, scope: &Scope) -> Option<StrictScope<'_>> {
        let enforceable = self.enforcement_mode(scope) == Some(EnforcementMode::Enforceable);
        // A scope with a live wind-down declaration keeps a strict caller even
        // once its evidence has gone, because that caller is the host's only
        // way to put down what it started. Nothing else passes: every other act
        // still meets `still_enforceable` inside `evaluate` and `consume`.
        if !enforceable && self.wind_downs.get(scope).is_none_or(BTreeMap::is_empty) {
            return None;
        }
        Some(StrictScope {
            engine: self,
            scope: scope.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VERIFIER: &str = "synthetic-probe";

    fn verifier_id() -> VerifierId {
        VerifierId(VERIFIER.to_string())
    }

    /// A trusted verifier standing in for a real boundary probe. It counts its
    /// probes so a test can assert the engine consulted it, and reports exactly
    /// the capability set it was built with — including the empty set, which
    /// models a host where nothing is actually enforced.
    struct SyntheticVerifier {
        id: VerifierId,
        confined: BTreeSet<Capability>,
        probes: std::cell::Cell<usize>,
    }

    impl SyntheticVerifier {
        fn new(id: &str, confined: &[Capability]) -> Self {
            Self {
                id: VerifierId(id.to_string()),
                confined: confined.iter().copied().collect(),
                probes: std::cell::Cell::new(0),
            }
        }
        /// How many times this verifier has been probed.
        fn probes(&self) -> usize {
            self.probes.get()
        }

        fn all(id: &str) -> Self {
            Self::new(
                id,
                &[
                    Capability::FilesystemRead,
                    Capability::FilesystemWrite,
                    Capability::ProcessTool,
                    Capability::ProcessInput,
                    Capability::Egress,
                    Capability::Report,
                ],
            )
        }
    }

    impl EnforcementVerifier for SyntheticVerifier {
        fn id(&self) -> VerifierId {
            self.id.clone()
        }
        fn probe(&self, _scope: &Scope, _platform: Platform) -> BTreeSet<Capability> {
            self.probes.set(self.probes.get() + 1);
            self.confined.clone()
        }
    }

    /// A fake worker launcher. It never spawns anything: it only increments a
    /// counter when a permit is successfully consumed, so "how many workers
    /// would have started" is observable without starting one.
    #[derive(Default)]
    struct FakeExecutor {
        launches: usize,
        writes: usize,
    }

    impl FakeExecutor {
        /// The only way to "act": a permit must be consumed first, and a
        /// refused consumption performs nothing at all.
        fn run(&mut self, engine: &mut PolicyEngine, permit: &Permit) -> Result<(), Denial> {
            engine.consume(permit)?;
            match permit.capability() {
                Capability::ProcessTool => self.launches += 1,
                Capability::FilesystemWrite => self.writes += 1,
                _ => {}
            }
            Ok(())
        }
    }

    fn scope() -> Scope {
        Scope::new("1384", "coder", "r75guards2-1", "attempt-a")
    }

    fn grant() -> Grant {
        Grant {
            read_roots: ["/in".to_string()].into_iter().collect(),
            write_roots: ["/out".to_string()].into_iter().collect(),
            tools: ["provider-a".to_string()].into_iter().collect(),
            hosts: ["provider-a.invalid".to_string()].into_iter().collect(),
            outbox: Some("/out/report".to_string()),
        }
    }

    /// An engine on a supported platform with `scope()` declared and its
    /// enforcement verified by the trusted synthetic probe.
    fn engine_ready() -> PolicyEngine {
        let mut engine = PolicyEngine::new(Platform::Darwin, [verifier_id()]);
        assert!(engine.declare(scope(), grant()).accepted());
        let verifier = SyntheticVerifier::all(VERIFIER);
        let proof = verify_enforcement(&verifier, &scope(), Platform::Darwin)
            .expect("supported platform with a confining probe yields a proof");
        engine
            .accept_enforcement(proof)
            .expect("trusted verifier, declared scope");
        engine
    }

    fn request(action: Action, change: Option<&str>, revision: u64) -> Request {
        Request {
            scope: scope(),
            action,
            change: change.map(str::to_string),
            revision,
        }
    }

    fn approve(engine: &mut PolicyEngine, change: &str, revision: u64, target: &str, by: &str) {
        engine.consent_mut().record(
            ConsentKey {
                change: change.to_string(),
                revision,
                target: target.to_string(),
            },
            ConsentState::Approved {
                approver: by.to_string(),
            },
        );
    }

    /// Approve one *act*: the only way to answer a delivery.
    /// Approve a write at `path`, naming the act.
    fn approve_write(engine: &mut PolicyEngine, change: &str, revision: u64, path: &str, by: &str) {
        approve_act(
            engine,
            change,
            revision,
            &Action::Write {
                path: path.to_string(),
            },
            by,
        );
    }

    /// Approve starting `tool`, naming the act.
    fn approve_spawn(engine: &mut PolicyEngine, change: &str, revision: u64, tool: &str, by: &str) {
        approve_act(
            engine,
            change,
            revision,
            &Action::Spawn {
                tool: tool.to_string(),
            },
            by,
        );
    }

    /// Approve egress to `host`, naming the act.
    fn approve_egress(
        engine: &mut PolicyEngine,
        change: &str,
        revision: u64,
        host: &str,
        by: &str,
    ) {
        approve_act(
            engine,
            change,
            revision,
            &Action::Egress {
                host: host.to_string(),
            },
            by,
        );
    }

    fn approve_act(
        engine: &mut PolicyEngine,
        change: &str,
        revision: u64,
        action: &Action,
        by: &str,
    ) {
        engine.consent_mut().record_for(
            ActKey::for_action(action, change, revision),
            ConsentState::Approved {
                approver: by.to_string(),
            },
        );
    }

    // -- C07 · policy and real isolation ----------------------------------

    /// C07-CH. Characterises the measured gate order of
    /// `guards/worker-sandbox.ts:360-389`: the platform test comes first, and
    /// every later gate sits before any effect. The declaration-only part is
    /// what this engine adds: a grant that names the capability is *not*
    /// isolation, so with no verified proof the answer is still a denial.
    #[test]
    fn ch_declaration_alone_is_not_enforcement_and_platform_gates_first() {
        let mut declared = PolicyEngine::new(Platform::Darwin, [verifier_id()]);
        assert!(declared.declare(scope(), grant()).accepted());
        let read = request(
            Action::Read {
                path: "/in/spec.md".into(),
            },
            None,
            1,
        );
        assert_eq!(
            declared.evaluate(&read),
            Decision::Deny(Denial::EnforcementUnverified),
            "an allow-list declaration must never by itself pass the isolation gate"
        );

        // Platform first: on an unsupported host the answer is the platform
        // denial even though the scope is also unknown there.
        let mut unsupported = PolicyEngine::new(Platform::Unsupported, [verifier_id()]);
        assert_eq!(
            unsupported.evaluate(&read),
            Decision::Deny(Denial::PlatformUnsupported)
        );
    }

    /// C07-N. One allowed input root and one allowed output root: the task
    /// works at that boundary only, and its egress is limited to the allowed
    /// provider.
    #[test]
    fn n_allowed_boundary_permits_only_declared_targets() {
        let mut engine = engine_ready();
        let read = request(
            Action::Read {
                path: "/in/spec.md".into(),
            },
            None,
            1,
        );
        assert!(matches!(engine.evaluate(&read), Decision::Allow(_)));

        approve_write(&mut engine, "c1", 1, "/out/policy.rs", "user");
        let write = request(
            Action::Write {
                path: "/out/policy.rs".into(),
            },
            Some("c1"),
            1,
        );
        assert!(matches!(engine.evaluate(&write), Decision::Allow(_)));

        // Outside both roots, and a host that was never declared.
        let outside = request(
            Action::Read {
                path: "/etc/passwd".into(),
            },
            None,
            1,
        );
        assert_eq!(
            engine.evaluate(&outside),
            Decision::Deny(Denial::OutsideGrant)
        );
        approve_egress(&mut engine, "c2", 1, "other.invalid", "user");
        let other_host = request(
            Action::Egress {
                host: "other.invalid".into(),
            },
            Some("c2"),
            1,
        );
        assert_eq!(
            engine.evaluate(&other_host),
            Decision::Deny(Denial::OutsideGrant)
        );
    }

    /// C07-B. The same role on a different attempt is a different scope: the
    /// earlier attempt's grant and proof do not carry over, and the new
    /// attempt is re-verified from scratch rather than inheriting a pass.
    #[test]
    fn b_new_attempt_revalidates_scope() {
        let mut engine = engine_ready();
        let mut next = scope();
        next.attempt = "attempt-b".into();
        let read = Request {
            scope: next.clone(),
            action: Action::Read {
                path: "/in/spec.md".into(),
            },
            change: None,
            revision: 1,
        };
        assert_eq!(engine.evaluate(&read), Decision::Deny(Denial::UnknownScope));

        // Declaring the new attempt is still not enough; proof is per-scope.
        assert!(engine.declare(next.clone(), grant()).accepted());
        assert_eq!(
            engine.evaluate(&read),
            Decision::Deny(Denial::EnforcementUnverified)
        );

        let verifier = SyntheticVerifier::all(VERIFIER);
        let proof = verify_enforcement(&verifier, &next, Platform::Darwin).unwrap();
        engine.accept_enforcement(proof).unwrap();
        assert!(matches!(engine.evaluate(&read), Decision::Allow(_)));
        assert_eq!(
            verifier.probes(),
            1,
            "the new attempt was probed on its own"
        );
    }

    /// C07-X. On a host with no enforcement mechanism the worker count is
    /// zero and the missing requirement is visible. A proof cannot be minted
    /// there at all, so there is nothing for a caller to assert.
    #[test]
    fn x_unsupported_platform_creates_no_workers() {
        let verifier = SyntheticVerifier::all(VERIFIER);
        assert!(
            verify_enforcement(&verifier, &scope(), Platform::Unsupported).is_none(),
            "no proof is obtainable without a modelled boundary"
        );
        assert_eq!(verifier.probes(), 0, "an unfalsifiable probe is not run");

        let mut engine = PolicyEngine::new(Platform::Unsupported, [verifier_id()]);
        assert!(engine.declare(scope(), grant()).accepted());
        let mut fake = FakeExecutor::default();
        let spawn = request(
            Action::Spawn {
                tool: "provider-a".into(),
            },
            Some("c1"),
            1,
        );
        approve_spawn(&mut engine, "c1", 1, "provider-a", "user");
        match engine.evaluate(&spawn) {
            Decision::Deny(reason) => assert_eq!(reason, Denial::PlatformUnsupported),
            other => panic!("expected a platform denial, got {other:?}"),
        }
        assert_eq!(fake.launches, 0, "zero workers created");
        let _ = &mut fake;
    }

    /// C07-R. After the authority is withdrawn, the remaining work is not
    /// retried into a wider environment: every retry re-runs the same gates
    /// and keeps returning the same recorded reason. Retrying is allowed —
    /// silently widening is not.
    #[test]
    fn r_withdrawal_blocks_retries_without_widening() {
        let mut engine = engine_ready();
        approve_write(&mut engine, "c1", 1, "/out/policy.rs", "user");
        let write = request(
            Action::Write {
                path: "/out/policy.rs".into(),
            },
            Some("c1"),
            1,
        );
        assert!(matches!(engine.evaluate(&write), Decision::Allow(_)));

        engine.withdraw(&scope());
        let mut fake = FakeExecutor::default();
        for attempt in 0..3 {
            match engine.evaluate(&write) {
                Decision::Deny(reason) => {
                    assert_eq!(
                        reason,
                        Denial::UnknownScope,
                        "retry {attempt} kept the reason"
                    )
                }
                other => panic!("retry {attempt} widened to {other:?}"),
            }
        }
        assert_eq!(fake.writes, 0);
        // A broader request after withdrawal is no more acceptable than before.
        let broader = request(Action::Write { path: "/".into() }, Some("c1"), 1);
        assert_eq!(
            engine.evaluate(&broader),
            Decision::Deny(Denial::UnknownScope)
        );
        let _ = &mut fake;
    }

    /// C07 — withdrawal is scoped, not a global stop. A sibling attempt that
    /// was never withdrawn keeps working.
    #[test]
    fn withdrawal_does_not_globally_block_other_scopes() {
        let mut engine = engine_ready();
        let mut other = scope();
        other.attempt = "attempt-b".into();
        assert!(engine.declare(other.clone(), grant()).accepted());
        let verifier = SyntheticVerifier::all(VERIFIER);
        engine
            .accept_enforcement(verify_enforcement(&verifier, &other, Platform::Darwin).unwrap())
            .unwrap();

        engine.withdraw(&scope());
        let read = Request {
            scope: other,
            action: Action::Read {
                path: "/in/spec.md".into(),
            },
            change: None,
            revision: 1,
        };
        assert!(matches!(engine.evaluate(&read), Decision::Allow(_)));
    }

    // -- C08 · user approval ----------------------------------------------

    /// C08-CH. Characterisation: the staged guards carry no approval record at
    /// all (no consent/approval/revision symbol in `guards/worker-sandbox.ts`,
    /// `worker-sandbox-runner.ts` or `role-capabilities.ts`), so C08 is new
    /// here rather than a port. The observable consequence kept from the specs:
    /// an unanswered request is *not* an approval, and no record is treated as
    /// evidence of a current permission.
    #[test]
    fn ch_silence_is_not_approval_and_absence_is_not_permission() {
        let mut engine = engine_ready();
        let write = request(
            Action::Write {
                path: "/out/policy.rs".into(),
            },
            Some("c1"),
            1,
        );
        let key = ConsentKey {
            change: "c1".into(),
            revision: 1,
            target: "/out/policy.rs".into(),
        };
        assert_eq!(
            engine.evaluate(&write),
            Decision::AwaitingApproval(key.clone())
        );

        // Merely asking, repeatedly, never matures into a grant.
        engine
            .consent_mut()
            .record(key.clone(), ConsentState::Pending);
        assert_eq!(engine.evaluate(&write), Decision::AwaitingApproval(key));
    }

    /// C08-N. One approved task: the decision is reused for the identical
    /// scope and the same question is not asked twice.
    #[test]
    fn n_same_scope_reuses_the_decision() {
        let mut engine = engine_ready();
        approve_write(&mut engine, "c1", 1, "/out/policy.rs", "user");
        let write = request(
            Action::Write {
                path: "/out/policy.rs".into(),
            },
            Some("c1"),
            1,
        );
        for _ in 0..2 {
            assert!(matches!(engine.evaluate(&write), Decision::Allow(_)));
        }

        // Duplicate answers converge on one decision rather than stacking.
        let key = ConsentKey {
            change: "c1".into(),
            revision: 1,
            target: "/out/policy.rs".into(),
        };
        engine.consent_mut().record(
            key.clone(),
            ConsentState::Approved {
                approver: "user".into(),
            },
        );
        assert_eq!(
            engine.consent_mut().state(&key),
            Some(&ConsentState::Approved {
                approver: "user".into()
            })
        );
    }

    /// C08-B. After approval, a changed target or a newer revision is a new
    /// impact: only that execution waits, and the original approval keeps its
    /// own narrower scope.
    #[test]
    fn b_changed_target_or_revision_waits_again() {
        let mut engine = engine_ready();
        approve_write(&mut engine, "c1", 1, "/out/policy.rs", "user");
        let approved = request(
            Action::Write {
                path: "/out/policy.rs".into(),
            },
            Some("c1"),
            1,
        );
        assert!(matches!(engine.evaluate(&approved), Decision::Allow(_)));

        let other_target = request(
            Action::Write {
                path: "/out/Policy.md".into(),
            },
            Some("c1"),
            1,
        );
        assert_eq!(
            engine.evaluate(&other_target),
            Decision::AwaitingApproval(ConsentKey {
                change: "c1".into(),
                revision: 1,
                target: "/out/Policy.md".into(),
            })
        );

        let newer = request(
            Action::Write {
                path: "/out/policy.rs".into(),
            },
            Some("c1"),
            2,
        );
        assert_eq!(
            engine.evaluate(&newer),
            Decision::Deny(Denial::ConsentStale)
        );
        assert!(
            matches!(engine.evaluate(&approved), Decision::Allow(_)),
            "original kept"
        );
    }

    /// C08-X. A refused change cannot be executed by picking another provider:
    /// the refusal binds to the change, so a different tool and a different
    /// host for the same change are both refused.
    #[test]
    fn x_refusal_holds_across_providers() {
        let mut engine = engine_ready();
        assert!(engine
            .declare(scope(), {
                let mut g = grant();
                g.tools.insert("provider-b".into());
                g.hosts.insert("provider-b.invalid".into());
                g
            })
            .accepted());
        engine.consent_mut().record(
            ConsentKey {
                change: "c1".into(),
                revision: 1,
                target: "provider-a".into(),
            },
            ConsentState::Refused,
        );

        let mut fake = FakeExecutor::default();
        for target in ["provider-a", "provider-b"] {
            let spawn = request(
                Action::Spawn {
                    tool: target.into(),
                },
                Some("c1"),
                1,
            );
            assert_eq!(
                engine.evaluate(&spawn),
                Decision::Deny(Denial::ConsentRefused),
                "{target} must not launder the refused change"
            );
        }
        // Even an approval recorded for the other provider does not revive it.
        approve_egress(&mut engine, "c1", 1, "provider-b.invalid", "user");
        let egress = request(
            Action::Egress {
                host: "provider-b.invalid".into(),
            },
            Some("c1"),
            1,
        );
        assert_eq!(
            engine.evaluate(&egress),
            Decision::Deny(Denial::ConsentRefused)
        );
        assert_eq!(fake.launches, 0);
        let _ = &mut fake;

        // A different change is unaffected: the refusal is not a global block.
        approve_spawn(&mut engine, "c2", 1, "provider-a", "user");
        let other = request(
            Action::Spawn {
                tool: "provider-a".into(),
            },
            Some("c2"),
            1,
        );
        assert!(matches!(engine.evaluate(&other), Decision::Allow(_)));
    }

    /// C08-R. Withdrawn just before execution: zero new writes. The permit
    /// issued earlier is refused at consumption, so the gate — not the
    /// caller's goodwill — is what stops the effect.
    #[test]
    fn r_revocation_just_before_execution_writes_nothing() {
        let mut engine = engine_ready();
        approve_write(&mut engine, "c1", 1, "/out/policy.rs", "user");
        let write = request(
            Action::Write {
                path: "/out/policy.rs".into(),
            },
            Some("c1"),
            1,
        );
        let permit = match engine.evaluate(&write) {
            Decision::Allow(p) => p,
            other => panic!("expected an allow, got {other:?}"),
        };

        engine.consent_mut().record(
            ConsentKey {
                change: "c1".into(),
                revision: 1,
                target: "/out/policy.rs".into(),
            },
            ConsentState::Revoked,
        );
        let mut fake = FakeExecutor::default();
        assert_eq!(fake.run(&mut engine, &permit), Err(Denial::ConsentRevoked));
        assert_eq!(fake.writes, 0, "no new writes after revocation");
        assert_eq!(
            engine.evaluate(&write),
            Decision::Deny(Denial::ConsentRevoked)
        );
    }

    /// A permit authorises one action once. A replayed permit is refused and
    /// the counted fake executor does not run a second time.
    #[test]
    fn permit_is_single_use() {
        let mut engine = engine_ready();
        approve_spawn(&mut engine, "c1", 1, "provider-a", "user");
        let spawn = request(
            Action::Spawn {
                tool: "provider-a".into(),
            },
            Some("c1"),
            1,
        );
        let permit = match engine.evaluate(&spawn) {
            Decision::Allow(p) => p,
            other => panic!("expected an allow, got {other:?}"),
        };
        let mut fake = FakeExecutor::default();
        assert_eq!(fake.run(&mut engine, &permit), Ok(()));
        assert_eq!(
            fake.run(&mut engine, &permit),
            Err(Denial::PermitAlreadyUsed)
        );
        assert_eq!(
            fake.launches, 1,
            "exactly one counted execution behind the guard"
        );

        // A fresh evaluation issues a distinct permit, which works once.
        let again = match engine.evaluate(&spawn) {
            Decision::Allow(p) => p,
            other => panic!("expected an allow, got {other:?}"),
        };
        assert_ne!(again, permit);
        assert_eq!(fake.run(&mut engine, &again), Ok(()));
        assert_eq!(fake.launches, 2);
    }

    /// C07/C08: a worker cannot approve the scope it is itself requesting.
    #[test]
    fn self_approval_is_refused() {
        let mut engine = engine_ready();
        approve_write(&mut engine, "c1", 1, "/out/policy.rs", "r75guards2-1");
        let write = request(
            Action::Write {
                path: "/out/policy.rs".into(),
            },
            Some("c1"),
            1,
        );
        assert_eq!(
            engine.evaluate(&write),
            Decision::Deny(Denial::SelfApproval)
        );

        // The requesting role is equally unacceptable as an approver.
        approve_write(&mut engine, "c1", 1, "/out/policy.rs", "coder");
        assert_eq!(
            engine.evaluate(&write),
            Decision::Deny(Denial::SelfApproval)
        );
    }

    // ── C08: delivering input is its own act ──────────────────────────────

    fn deliver_ready() -> PolicyEngine {
        let mut engine = engine_ready();
        assert!(engine
            .declare_delivery(scope(), ["provider-a".to_string()].into_iter().collect())
            .accepted());
        // Re-arm: declaring delivery bumps the generation, as any authority
        // change does, so the evidence is re-installed for this scope.
        let verifier = SyntheticVerifier::all(VERIFIER);
        let proof = verify_enforcement(&verifier, &scope(), Platform::Darwin).expect("proof");
        engine.accept_enforcement(proof).expect("installed");
        engine
    }

    fn spawn(change: &str) -> Request {
        request(
            Action::Spawn {
                tool: "provider-a".into(),
            },
            Some(change),
            1,
        )
    }

    fn deliver(change: &str) -> Request {
        request(
            Action::Deliver {
                tool: "provider-a".into(),
            },
            Some(change),
            1,
        )
    }

    /// An approval given as "start this tool" is not consumed for a keystroke.
    #[test]
    fn a_spawn_approval_never_authorises_a_delivery() {
        let mut engine = deliver_ready();
        approve_spawn(&mut engine, "c1", 1, "provider-a", "user");
        assert!(matches!(engine.evaluate(&spawn("c1")), Decision::Allow(_)));
        // The same change, the same tool, the other act: nobody answered that.
        assert!(matches!(
            engine.evaluate(&deliver("c1")),
            Decision::AwaitingApproval(key) if key.target == "deliver:provider-a"
        ));
    }

    /// And the reverse: approving the delivery does not start the tool.
    #[test]
    fn a_delivery_approval_never_authorises_a_spawn() {
        let mut engine = deliver_ready();
        approve_act(
            &mut engine,
            "c1",
            1,
            &Action::Deliver {
                tool: "provider-a".into(),
            },
            "user",
        );
        assert!(matches!(
            engine.evaluate(&deliver("c1")),
            Decision::Allow(_)
        ));
        assert!(matches!(
            engine.evaluate(&spawn("c1")),
            Decision::AwaitingApproval(key) if key.target == "provider-a"
        ));
    }

    /// One change may carry both, when both were named in what was approved.
    #[test]
    fn one_change_carries_both_only_when_both_were_named() {
        let mut engine = deliver_ready();
        approve_spawn(&mut engine, "c1", 1, "provider-a", "user");
        approve_act(
            &mut engine,
            "c1",
            1,
            &Action::Deliver {
                tool: "provider-a".into(),
            },
            "user",
        );
        assert!(matches!(engine.evaluate(&spawn("c1")), Decision::Allow(_)));
        assert!(matches!(
            engine.evaluate(&deliver("c1")),
            Decision::Allow(_)
        ));
    }

    /// A refusal of one act blocks what it names; the other act under its own
    /// change is unaffected. A blocked change still blocks everything it
    /// covers, exactly as before.
    #[test]
    fn a_refusal_blocks_only_the_act_it_names() {
        let mut engine = deliver_ready();
        engine.consent_mut().record(
            ConsentKey {
                change: "c-deliver".into(),
                revision: 1,
                target: "deliver:provider-a".into(),
            },
            ConsentState::Refused,
        );
        approve_spawn(&mut engine, "c-spawn", 1, "provider-a", "user");
        assert_eq!(
            engine.evaluate(&deliver("c-deliver")),
            Decision::Deny(Denial::ConsentRefused)
        );
        assert!(
            matches!(engine.evaluate(&spawn("c-spawn")), Decision::Allow(_)),
            "the spawn under its own change still stands"
        );
        // As today: the refused change blocks every target it covers.
        assert_eq!(
            engine.evaluate(&spawn("c-deliver")),
            Decision::Deny(Denial::ConsentRefused)
        );
    }

    /// A grant that names the tool authorises starting it and nothing more:
    /// without a delivery declaration the delivery is outside the grant.
    #[test]
    fn a_tool_grant_alone_leaves_delivery_outside_the_grant() {
        let mut engine = engine_ready();
        approve_act(
            &mut engine,
            "c1",
            1,
            &Action::Deliver {
                tool: "provider-a".into(),
            },
            "user",
        );
        assert_eq!(
            engine.evaluate(&deliver("c1")),
            Decision::Deny(Denial::OutsideGrant)
        );
        assert_eq!(engine.delivery_tools(&scope()), None);
    }

    /// Withdrawing delivery alone leaves the spawn authority intact.
    #[test]
    fn delivery_can_be_withdrawn_on_its_own() {
        let mut engine = deliver_ready();
        approve_spawn(&mut engine, "c1", 1, "provider-a", "user");
        approve_act(
            &mut engine,
            "c1",
            1,
            &Action::Deliver {
                tool: "provider-a".into(),
            },
            "user",
        );
        assert!(engine.declare_delivery(scope(), BTreeSet::new()).accepted());
        let verifier = SyntheticVerifier::all(VERIFIER);
        let proof = verify_enforcement(&verifier, &scope(), Platform::Darwin).expect("proof");
        engine.accept_enforcement(proof).expect("installed");
        assert_eq!(
            engine.evaluate(&deliver("c1")),
            Decision::Deny(Denial::OutsideGrant)
        );
        assert!(matches!(engine.evaluate(&spawn("c1")), Decision::Allow(_)));
    }

    /// A delivery permit is not spendable as a spawn, and the reverse.
    #[test]
    fn a_delivery_permit_is_not_a_spawn_permit() {
        let mut engine = deliver_ready();
        approve_act(
            &mut engine,
            "c1",
            1,
            &Action::Deliver {
                tool: "provider-a".into(),
            },
            "user",
        );
        let Decision::Allow(permit) = engine.evaluate(&deliver("c1")) else {
            panic!("the delivery was approved");
        };
        assert_eq!(permit.capability(), Capability::ProcessInput);
        assert_eq!(permit.target(), "provider-a");
        // Consuming it re-runs the gates for a delivery, not for a spawn.
        assert_eq!(engine.consume(&permit), Ok(()));
        assert!(matches!(
            engine.evaluate(&spawn("c1")),
            Decision::AwaitingApproval(_)
        ));
    }

    /// Withdrawing the scope clears the delivery declaration too.
    #[test]
    fn withdrawing_a_scope_clears_its_delivery_declaration() {
        let mut engine = deliver_ready();
        assert!(engine.delivery_tools(&scope()).is_some());
        engine.withdraw(&scope());
        assert_eq!(engine.delivery_tools(&scope()), None);
    }

    /// A tool name may not make one act's decision readable as another's.
    ///
    /// The collision the review found: a tool literally named with the
    /// delivery prefix has a *spawn* consent target byte-identical to the
    /// *delivery* consent target of the tool without it.
    #[test]
    fn no_tool_name_can_launder_a_spawn_approval_into_a_delivery() {
        let mut engine = PolicyEngine::new(Platform::Darwin, [verifier_id()]);
        // A tool whose own name is the delivery target of tool "x" is now
        // refused at declaration time, and nothing is declared with it.
        let report = engine.declare(
            scope(),
            Grant {
                tools: [format!("{DELIVER_TARGET_PREFIX}x")].into_iter().collect(),
                ..grant()
            },
        );
        assert_eq!(report.rejected, vec![format!("{DELIVER_TARGET_PREFIX}x")]);
        assert!(engine.grant_for(&scope()).is_none());

        // The structural guarantee is unchanged, and is what this case is
        // about: declare the ordinary tool, declare delivery for "x", approve
        // the *spawn* act, and the delivery is still unanswered.
        assert!(engine.declare(scope(), grant()).accepted());
        assert!(engine
            .declare_delivery(scope(), ["x".to_string()].into_iter().collect())
            .accepted());
        let verifier = SyntheticVerifier::all(VERIFIER);
        let proof = verify_enforcement(&verifier, &scope(), Platform::Darwin).expect("proof");
        engine.accept_enforcement(proof).expect("installed");
        approve_spawn(&mut engine, "c1", 1, "provider-a", "user");
        approve(&mut engine, "c1", 1, "x", "user");

        // Typing into tool "x" was never approved by anybody.
        let delivery = request(Action::Deliver { tool: "x".into() }, Some("c1"), 1);
        assert!(
            !matches!(engine.evaluate(&delivery), Decision::Allow(_)),
            "a spawn approval must never be consumed as a delivery"
        );
    }

    /// Expectation changed in this cut. Before: a decision recorded the
    /// act-blind way answered every pre-existing action. Now: it is still
    /// recorded and still readable through [`ConsentLedger::state`], but it
    /// answers nothing — naming the act is the only way to answer one.
    #[test]
    fn an_act_blind_decision_no_longer_answers_any_action() {
        let cases = [
            (
                Action::Write {
                    path: "/out/policy.rs".into(),
                },
                "/out/policy.rs",
            ),
            (
                Action::Spawn {
                    tool: "provider-a".into(),
                },
                "provider-a",
            ),
            (
                Action::Egress {
                    host: "provider-a.invalid".into(),
                },
                "provider-a.invalid",
            ),
        ];
        for (action, target) in cases {
            let mut engine = engine_ready();
            // Recorded exactly as a caller recorded it before this cut.
            approve(&mut engine, "c1", 1, target, "user");
            assert!(
                matches!(
                    engine.evaluate(&request(action.clone(), Some("c1"), 1)),
                    Decision::AwaitingApproval(_)
                ),
                "{action:?} must no longer be answered by an act-blind decision"
            );
            // Naming the act answers it, and nothing else.
            approve_act(&mut engine, "c1", 1, &action, "user");
            assert!(matches!(
                engine.evaluate(&request(action.clone(), Some("c1"), 1)),
                Decision::Allow(_)
            ));
            // And it is still readable through the act-blind accessor.
            assert_eq!(
                engine.consent_mut().state(&ConsentKey {
                    change: "c1".into(),
                    revision: 1,
                    target: target.to_string(),
                }),
                Some(&ConsentState::Approved {
                    approver: "user".into()
                })
            );
        }
    }

    /// A delivery is answerable only by an act-named decision: an act-blind
    /// record for the same target, however spelled, is not consumed for it.
    #[test]
    fn a_delivery_is_never_answered_by_an_act_blind_record() {
        let mut engine = deliver_ready();
        approve(&mut engine, "c1", 1, "deliver:provider-a", "user");
        assert!(!matches!(
            engine.evaluate(&deliver("c1")),
            Decision::Allow(_)
        ));
        // The act-named decision is what answers it.
        approve_act(
            &mut engine,
            "c1",
            1,
            &Action::Deliver {
                tool: "provider-a".into(),
            },
            "user",
        );
        assert!(matches!(
            engine.evaluate(&deliver("c1")),
            Decision::Allow(_)
        ));
    }

    /// A tool whose name would spell another act's target is dropped from the
    /// declaration: defence in depth on top of the structural fix.
    #[test]
    fn a_tool_named_with_the_delivery_prefix_is_not_declared() {
        let mut engine = PolicyEngine::new(Platform::Darwin, [verifier_id()]);
        // The whole declaration is refused, and the ordinary tool beside the
        // reserved one is not declared either: nothing is half-declared.
        let report = engine.declare(
            scope(),
            Grant {
                tools: [
                    format!("{DELIVER_TARGET_PREFIX}x"),
                    "provider-a".to_string(),
                ]
                .into_iter()
                .collect(),
                ..grant()
            },
        );
        assert_eq!(report.rejected, vec![format!("{DELIVER_TARGET_PREFIX}x")]);
        assert!(engine.grant_for(&scope()).is_none());
        assert_eq!(
            engine.evaluate(&spawn("c1")),
            Decision::Deny(Denial::UnknownScope),
            "a refused declaration leaves the scope closed, not part-armed"
        );

        // Re-declared without the reserved name, everything works as before.
        assert!(engine.declare(scope(), grant()).accepted());
        let verifier = SyntheticVerifier::all(VERIFIER);
        let proof = verify_enforcement(&verifier, &scope(), Platform::Darwin).expect("proof");
        engine.accept_enforcement(proof).expect("installed");
        approve_spawn(&mut engine, "c1", 1, "provider-a", "user");
        assert!(matches!(engine.evaluate(&spawn("c1")), Decision::Allow(_)));
    }

    // ── D04 wind-down (Pol6) ────────────────────────────────────────────

    /// The one session `scope()` created, as declared.
    fn session() -> SessionRef {
        SessionRef::new("session-a", 7)
    }

    /// A scope armed with **enforceable** evidence, with delivery declared.
    ///
    /// The wind-down fixtures used `deliver_ready`, which arms through the
    /// legacy `accept_enforcement` path — diagnostic evidence. Since pol9 that
    /// does not arm leg 1 of the stop rule, so the fixtures that mean to test
    /// something else are re-armed here rather than retired; the one case that
    /// means to show the diagnostic refusal keeps `deliver_ready` and is named
    /// for it.
    fn armed_ready() -> PolicyEngine {
        let (mut engine, _clock, _verifier) = booted();
        assert!(engine
            .declare_delivery(scope(), ["provider-a".to_string()].into_iter().collect())
            .accepted());
        // Declaring delivery bumps the generation, so the probe comes after it.
        engine
            .probe_enforcement(&scope(), life())
            .expect("a declared scope with a confining probe is enforceable");
        engine
    }

    /// What the transport observed when `session()` was created.
    const CREATION_IDENTITY: &str = "mint-9f2c:1700000000";

    /// What the transport observed after the backend re-issued the same id and
    /// generation: a different creation wearing a declared name.
    const REISSUED_IDENTITY: &str = "mint-41ab:1700000600";

    /// The witness `session()`'s creation minted. Opaque; never rendered.
    fn witness() -> CreationWitness {
        CreationWitness::observed(CREATION_IDENTITY).expect("an observed identity")
    }

    /// A witness no creation of `session()` ever minted.
    fn other_witness() -> CreationWitness {
        CreationWitness::observed(REISSUED_IDENTITY).expect("an observed identity")
    }

    /// The one session `scope()` created, with the witness it was born with.
    fn declared_sessions() -> BTreeMap<SessionRef, CreationWitness> {
        [(session(), witness())].into_iter().collect()
    }

    /// **pol12 (Wave26bReview, Group 2).** Write-once was applied to the
    /// witness *field* as well as the pair, so a session first declared
    /// unwitnessed could never learn its witness.
    ///
    /// Input: `declare_wind_down({S})`, then
    /// `declare_wind_down_witnessed({S: W})`, then a stop. The second
    /// declaration re-points nothing — it names the creation S already was —
    /// and it strictly strengthens the gate. Leaving the record at
    /// `witness: None` allows the stop on enforceable evidence alone and means
    /// `WindDownNotTheSameSession` can never fire for S, so a re-issued
    /// session wearing S's name is stopped.
    #[test]
    fn pol12_an_unwitnessed_declaration_may_learn_its_witness_once() {
        let mut engine = armed_ready();
        // First: the port did not carry a witness.
        engine.declare_wind_down(scope(), [session()].into_iter().collect());
        // Then the creation's own witness arrives.
        engine.declare_wind_down_witnessed(scope(), declared_sessions());

        // A stop of a *re-issued* session wearing S's name must now be caught.
        assert_eq!(
            engine.evaluate(&wind_down_with(
                WindDown::owned_and_reachable_at(other_witness()),
                "c1"
            )),
            Decision::Deny(Denial::WindDownNotTheSameSession),
            "the learned witness must be compared"
        );
        // A stop that states no witness at all is refused too, rather than
        // riding on enforceable evidence.
        assert_eq!(
            engine.evaluate(&wind_down_with(
                WindDown {
                    owns_session: Fact::ObservedTrue,
                    session_reachable: Fact::ObservedTrue,
                    creation_witness: None,
                },
                "c2"
            )),
            Decision::Deny(Denial::WindDownUnwitnessed)
        );
        // And the real session still stops.
        assert!(matches!(
            engine.evaluate(&wind_down("c3")),
            Decision::Allow(_) | Decision::AwaitingApproval { .. }
        ));
    }

    /// A witnessed record is never weakened, replaced or re-pointed: a later
    /// unwitnessed declaration leaves it alone, and so does a declaration
    /// naming a different creation.
    #[test]
    fn pol12_a_witnessed_declaration_is_never_weakened_or_re_pointed() {
        let mut engine = armed_ready();
        engine.declare_wind_down_witnessed(scope(), declared_sessions());
        // Weaker: no witness at all.
        engine.declare_wind_down(scope(), [session()].into_iter().collect());
        // Different: another creation's witness, under the same name.
        engine.declare_wind_down_witnessed(
            scope(),
            [(session(), other_witness())].into_iter().collect(),
        );
        assert_eq!(
            engine.evaluate(&wind_down_with(
                WindDown::owned_and_reachable_at(other_witness()),
                "c1"
            )),
            Decision::Deny(Denial::WindDownNotTheSameSession),
            "a witnessed record must not be re-pointed"
        );
        assert!(matches!(
            engine.evaluate(&wind_down("c2")),
            Decision::Allow(_) | Decision::AwaitingApproval { .. }
        ));
    }

    fn wind_down_ready() -> PolicyEngine {
        let mut engine = armed_ready();
        // Declared at creation, while the scope is armed in enforceable mode,
        // and about the creation the session was actually born as.
        engine.declare_wind_down_witnessed(scope(), declared_sessions());
        engine
    }

    fn verb_act(verb: WindDownVerb, facts: WindDown) -> Action {
        Action::WindDown {
            tool: "provider-a".into(),
            session: session(),
            verb,
            facts,
        }
    }

    fn wind_down_with(facts: WindDown, change: &str) -> Request {
        request(verb_act(WindDownVerb::Stop, facts), Some(change), 1)
    }

    fn wind_down(change: &str) -> Request {
        wind_down_with(WindDown::owned_and_reachable_at(witness()), change)
    }

    /// A confirm-stop of the same declared session: owned, witnessed, and with
    /// nothing said about transport, because it sends nothing.
    fn confirm_stop(change: &str) -> Request {
        request(
            verb_act(
                WindDownVerb::ConfirmStop,
                WindDown {
                    owns_session: Fact::ObservedTrue,
                    session_reachable: Fact::NotObserved,
                    creation_witness: Some(witness()),
                },
            ),
            Some(change),
            1,
        )
    }

    /// A release of the same declared session.
    fn release_with(facts: WindDown, change: &str) -> Request {
        request(verb_act(WindDownVerb::Release, facts), Some(change), 1)
    }

    fn revoke_act(engine: &mut PolicyEngine, change: &str, revision: u64, action: &Action) {
        engine.consent_mut().record_for(
            ActKey::for_action(action, change, revision),
            ConsentState::Revoked,
        );
    }

    /// The case the host entry had to answer by omission: an attempt whose
    /// authority was withdrawn must still be able to end the session it
    /// created, or withdrawing authority is what leaves an orphan running.
    #[test]
    fn an_owned_enforceable_wind_down_survives_withdrawal_of_the_starting_approval() {
        let mut engine = wind_down_ready();
        approve_act(
            &mut engine,
            "c1",
            1,
            &Action::Deliver {
                tool: "provider-a".into(),
            },
            "user",
        );
        assert!(matches!(
            engine.evaluate(&deliver("c1")),
            Decision::Allow(_)
        ));

        engine.withdraw(&scope());

        // Everything the withdrawal was meant to stop is stopped.
        assert_eq!(
            engine.evaluate(&spawn("c1")),
            Decision::Deny(Denial::UnknownScope)
        );
        assert_eq!(
            engine.evaluate(&deliver("c1")),
            Decision::Deny(Denial::UnknownScope)
        );
        // The one safe direction is still open, and it is positively granted.
        let Decision::Allow(permit) = engine.evaluate(&wind_down("c1")) else {
            panic!("a withdrawn attempt must still be able to stop its own session");
        };
        assert_eq!(permit.capability(), Capability::ProcessStop);
        assert_eq!(engine.consume(&permit), Ok(()));
    }

    /// An unowned session is refused however much consent exists, including a
    /// wind-down approval for the very same target.
    #[test]
    fn an_unowned_session_is_refused_with_every_consent_present() {
        let mut engine = wind_down_ready();
        let act = verb_act(WindDownVerb::Stop, WindDown::owned_and_reachable());
        approve_act(&mut engine, "c1", 1, &act, "user");
        approve_spawn(&mut engine, "c1", 1, "provider-a", "user");
        approve(&mut engine, "c1", 1, "stop:provider-a", "user");

        let facts = WindDown {
            creation_witness: None,
            owns_session: Fact::ObservedFalse,
            session_reachable: Fact::ObservedTrue,
        };
        assert_eq!(
            engine.evaluate(&wind_down_with(facts, "c1")),
            Decision::Deny(Denial::WindDownNotOwned)
        );
    }

    /// Ownership that was never observed is refused, and refused differently
    /// from ownership observed to be false.
    #[test]
    fn ownership_not_observed_is_refused_and_distinct_from_observed_false() {
        let mut engine = wind_down_ready();
        for facts in [
            WindDown::default(),
            WindDown {
                creation_witness: None,
                owns_session: Fact::NotObserved,
                session_reachable: Fact::ObservedTrue,
            },
            WindDown {
                creation_witness: None,
                owns_session: Fact::ObservedTrue,
                session_reachable: Fact::NotObserved,
            },
        ] {
            assert_eq!(
                engine.evaluate(&wind_down_with(facts, "c1")),
                Decision::Deny(Denial::WindDownUnobserved),
                "silence must not read as an observation: {facts:?}"
            );
        }
        assert_eq!(
            engine.evaluate(&wind_down_with(
                WindDown {
                    creation_witness: None,
                    owns_session: Fact::ObservedTrue,
                    session_reachable: Fact::ObservedFalse,
                },
                "c1"
            )),
            // Changed expectation (pol8: `WindDownUnenforceable`): reachability
            // observed false is the caller's transport leg, not the engine's.
            Decision::Deny(Denial::WindDownUnreachable)
        );
        assert!(!Fact::NotObserved.holds() && !Fact::ObservedFalse.holds());
        assert!(Fact::ObservedTrue.holds());
    }

    /// A revoked wind-down is refused as revoked, and the rest of the change
    /// carries on. The reverse holds too: revoking the work does not strand the
    /// session.
    #[test]
    fn a_wind_down_revocation_and_a_delivery_revocation_do_not_touch_each_other() {
        let deliver_act = Action::Deliver {
            tool: "provider-a".into(),
        };
        let stop_act = verb_act(WindDownVerb::Stop, WindDown::owned_and_reachable());

        // Wind-down revoked; delivery stays allowed.
        let mut engine = wind_down_ready();
        approve_act(&mut engine, "c1", 1, &deliver_act, "user");
        revoke_act(&mut engine, "c1", 1, &stop_act);
        assert_eq!(
            engine.evaluate(&wind_down("c1")),
            Decision::Deny(Denial::ConsentRevoked),
            "an explicit revocation of the cleanup must still block it"
        );
        assert!(matches!(
            engine.evaluate(&deliver("c1")),
            Decision::Allow(_)
        ));

        // Delivery revoked; the session can still be wound down.
        let mut engine = wind_down_ready();
        revoke_act(&mut engine, "c1", 1, &deliver_act);
        assert_eq!(
            engine.evaluate(&deliver("c1")),
            Decision::Deny(Denial::ConsentRevoked)
        );
        assert!(matches!(
            engine.evaluate(&wind_down("c1")),
            Decision::Allow(_)
        ));

        // An explicit refusal of the cleanup blocks it just as plainly.
        let mut engine = wind_down_ready();
        engine.consent_mut().record_for(
            ActKey::for_action(&stop_act, "c1", 1),
            ConsentState::Refused,
        );
        assert_eq!(
            engine.evaluate(&wind_down("c1")),
            Decision::Deny(Denial::ConsentRefused)
        );
    }

    /// No approval for another act answers a wind-down, and a wind-down answers
    /// none of them — at the same target string in both directions.
    #[test]
    fn no_other_act_answers_a_wind_down_and_a_wind_down_answers_no_other_act() {
        let stop_act = verb_act(WindDownVerb::Stop, WindDown::owned_and_reachable());

        // A spawn approval at the same target does not answer a wind-down: the
        // wind-down is allowed on its declaration and facts, and refused the
        // moment the declaration is taken away, approval or no approval.
        let mut engine = wind_down_ready();
        approve_spawn(&mut engine, "c1", 1, "provider-a", "user");
        approve(&mut engine, "c1", 1, "stop:provider-a", "user");
        approve_act(
            &mut engine,
            "c1",
            1,
            &Action::Spawn {
                tool: "provider-a".into(),
            },
            "user",
        );
        engine.declare_wind_down(scope(), BTreeSet::new());
        assert_eq!(
            engine.evaluate(&wind_down("c1")),
            // Changed expectation (pol7: `OutsideGrant`).
            Decision::Deny(Denial::WindDownUndeclared),
            "a spawn approval must never stand in for a wind-down declaration"
        );

        // And the wind-down answers nothing else: with only the wind-down act
        // approved, a spawn and a delivery are still unanswered.
        let mut engine = wind_down_ready();
        approve_act(&mut engine, "c1", 1, &stop_act, "user");
        assert!(matches!(
            engine.evaluate(&spawn("c1")),
            Decision::AwaitingApproval(_)
        ));
        assert!(matches!(
            engine.evaluate(&deliver("c1")),
            Decision::AwaitingApproval(_)
        ));
        let write = request(
            Action::Write {
                path: "/out/w".into(),
            },
            Some("c1"),
            1,
        );
        assert!(matches!(
            engine.evaluate(&write),
            Decision::AwaitingApproval(_)
        ));
        let egress = request(
            Action::Egress {
                host: "provider-a.invalid".into(),
            },
            Some("c1"),
            1,
        );
        assert!(matches!(
            engine.evaluate(&egress),
            Decision::AwaitingApproval(_)
        ));
    }

    /// The wind-down target is its own, and the capability is its own.
    #[test]
    fn a_wind_down_has_its_own_target_and_capability() {
        let act = verb_act(WindDownVerb::Stop, WindDown::owned_and_reachable());
        assert_eq!(act.capability(), Capability::ProcessStop);
        assert_eq!(act.target(), "provider-a");
        assert_eq!(act.consent_target(), "stop:provider-a");
        assert_ne!(
            act.consent_target(),
            Action::Spawn {
                tool: "provider-a".into()
            }
            .consent_target()
        );
        assert_ne!(
            act.consent_target(),
            Action::Deliver {
                tool: "provider-a".into()
            }
            .consent_target()
        );
        // An act-blind decision never answers it, whatever its target spells.
        let mut engine = wind_down_ready();
        approve(&mut engine, "c1", 1, "stop:provider-a", "user");
        assert_eq!(
            engine
                .consent_mut()
                .state_for(&ActKey::for_action(&act, "c1", 1)),
            None
        );
    }

    /// Winding down a session that was never declared for this scope is
    /// refused, and declaring one does not touch any other act's authority.
    #[test]
    fn a_wind_down_must_be_declared_and_declaring_one_widens_nothing() {
        let mut engine = armed_ready();
        // Changed expectation (pol7: `OutsideGrant`): an undeclared session now
        // has its own reason, because it is the engine's own record that is
        // missing rather than a grant the caller stepped outside of.
        assert_eq!(
            engine.evaluate(&wind_down("c1")),
            Decision::Deny(Denial::WindDownUndeclared)
        );
        approve_act(
            &mut engine,
            "c1",
            1,
            &Action::Deliver {
                tool: "provider-a".into(),
            },
            "user",
        );
        let Decision::Allow(delivery) = engine.evaluate(&deliver("c1")) else {
            panic!("delivery should be allowed");
        };
        // Declaring a wind-down leaves that live permit spendable: it bumps no
        // generation, because a wind-down permit binds to no authority stamp.
        engine.declare_wind_down(scope(), [session()].into_iter().collect());
        assert_eq!(engine.consume(&delivery), Ok(()));
        assert_eq!(engine.wind_down_sessions(&scope()), vec![session()]);
        assert!(engine.declares_wind_down(&scope(), &session()));
        // The same id at another generation is another session.
        assert!(!engine.declares_wind_down(&scope(), &SessionRef::new("session-a", 8)));
        assert!(matches!(
            engine.evaluate(&wind_down("c1")),
            Decision::Allow(_)
        ));
    }

    // ── Pol8: the target, the verb, the stamp and the strict path ───────

    /// The engine checks membership of its own declaration. A session it has no
    /// record of is refused whatever the caller asserts, and the same id at
    /// another generation is a different session.
    #[test]
    fn an_undeclared_session_is_refused_however_the_caller_describes_it() {
        let mut engine = wind_down_ready();
        for (unknown, note) in [
            (SessionRef::new("session-b", 7), "another id"),
            (
                SessionRef::new("session-a", 8),
                "the same id, re-used later",
            ),
        ] {
            let act = Action::WindDown {
                tool: "provider-a".into(),
                session: unknown,
                verb: WindDownVerb::Stop,
                facts: WindDown::owned_and_reachable(),
            };
            assert_eq!(
                engine.evaluate(&request(act, Some("c1"), 1)),
                Decision::Deny(Denial::WindDownUndeclared),
                "{note}"
            );
        }
    }

    /// Ownership is two independent requirements. The engine's declaration must
    /// name the session *and* the caller must observe that it still owns it;
    /// either one alone is not enough.
    #[test]
    fn the_engines_record_and_the_callers_observation_must_both_agree() {
        let mut engine = wind_down_ready();
        // Declared, but the caller says it does not own it.
        let honest = WindDown {
            creation_witness: None,
            owns_session: Fact::ObservedFalse,
            session_reachable: Fact::ObservedTrue,
        };
        assert_eq!(
            engine.evaluate(&wind_down_with(honest, "c1")),
            Decision::Deny(Denial::WindDownNotOwned)
        );
        // Observed owned, but not declared.
        let mut blank = deliver_ready();
        assert_eq!(
            blank.evaluate(&wind_down("c1")),
            Decision::Deny(Denial::WindDownUndeclared)
        );
    }

    /// Half of enforceability is the engine's own record and is not the
    /// caller's to assert: a session declared by a scope that was never armed
    /// cannot be stopped, however confidently the facts arrive. Releasing it
    /// stays available, because a release destroys nothing.
    #[test]
    fn a_stop_rests_on_the_engines_record_that_the_scope_was_armed() {
        let mut engine = PolicyEngine::new(Platform::Darwin, [verifier_id()]);
        engine.declare_wind_down(scope(), [session()].into_iter().collect());
        assert_eq!(
            engine.evaluate(&wind_down("c1")),
            Decision::Deny(Denial::WindDownUnenforceable),
            "declaring late cannot manufacture the authority to stop"
        );
        assert!(matches!(
            engine.evaluate(&release_with(WindDown::owned_and_reachable(), "c1")),
            Decision::Allow(_)
        ));
    }

    /// The host's path: enforceable evidence, the engine's own `withdraw`, and
    /// a wind-down still obtainable and spendable through the strict scope —
    /// and nothing else riding that path.
    #[test]
    fn a_wind_down_is_obtainable_and_spendable_through_a_withdrawn_strict_scope() {
        let (mut engine, _clock, _verifier) = booted();
        engine
            .probe_enforcement(&scope(), life())
            .expect("enforceable");
        engine.declare_wind_down_witnessed(scope(), declared_sessions());
        engine.withdraw(&scope());

        let Some(mut strict) = engine.strict(&scope()) else {
            panic!("a scope that declared a wind-down keeps a strict caller for it");
        };
        let Decision::Allow(permit) = strict.evaluate(&wind_down("c1")) else {
            panic!("withdrawing authority must not strand the session it started");
        };
        // Everything else on the same strict caller still meets the gate.
        assert_eq!(
            strict.evaluate(&request(read_action(), None, 1)),
            Decision::Deny(Denial::EnforcementUnverified),
            "only the wind-down is exempt"
        );
        assert_eq!(strict.consume(&permit), Ok(()));
        assert_eq!(strict.consume(&permit), Err(Denial::PermitAlreadyUsed));
    }

    /// A wind-down skips the authority comparison, so the permit carries the
    /// identity of the engine that minted it and that is compared instead.
    #[test]
    fn a_wind_down_permit_is_not_spendable_at_another_engine() {
        let mut mine = wind_down_ready();
        let Decision::Allow(permit) = mine.evaluate(&wind_down("c1")) else {
            panic!("expected an allow");
        };
        let mut theirs = wind_down_ready();
        assert_eq!(
            theirs.consume(&permit),
            Err(Denial::AuthoritySuperseded),
            "an identically configured engine is not the same engine"
        );
        // And it is still unspent at the engine that issued it.
        assert_eq!(mine.consume(&permit), Ok(()));
    }

    /// Release and stop are separate acts: separately refusable, separately
    /// revocable, and neither answers for the other.
    #[test]
    fn a_release_and_a_stop_are_refused_and_revoked_separately() {
        let unreachable = WindDown {
            creation_witness: None,
            owns_session: Fact::ObservedTrue,
            session_reachable: Fact::ObservedFalse,
        };
        // A release consults neither of the stop's own legs.
        let mut engine = wind_down_ready();
        assert!(matches!(
            engine.evaluate(&release_with(unreachable, "c1")),
            Decision::Allow(_)
        ));
        assert_eq!(
            engine.evaluate(&wind_down_with(unreachable, "c1")),
            // Changed expectation (pol8: `WindDownUnenforceable`): the engine's
            // leg held here, so the refusal names the transport leg.
            Decision::Deny(Denial::WindDownUnreachable)
        );
        assert_eq!(
            verb_act(WindDownVerb::Release, unreachable).consent_target(),
            "release:provider-a"
        );

        // Revoking the stop leaves the release standing.
        let mut engine = wind_down_ready();
        revoke_act(
            &mut engine,
            "c1",
            1,
            &verb_act(WindDownVerb::Stop, WindDown::owned_and_reachable()),
        );
        assert_eq!(
            engine.evaluate(&wind_down("c1")),
            Decision::Deny(Denial::ConsentRevoked)
        );
        assert!(matches!(
            engine.evaluate(&release_with(WindDown::owned_and_reachable(), "c1")),
            Decision::Allow(_)
        ));

        // And the reverse: revoking the release leaves the stop standing.
        let mut engine = wind_down_ready();
        revoke_act(
            &mut engine,
            "c1",
            1,
            &verb_act(WindDownVerb::Release, WindDown::owned_and_reachable()),
        );
        assert_eq!(
            engine.evaluate(&release_with(WindDown::owned_and_reachable(), "c1")),
            Decision::Deny(Denial::ConsentRevoked)
        );
        assert!(matches!(
            engine.evaluate(&wind_down("c1")),
            Decision::Allow(_)
        ));
    }

    /// A release permit re-admits as a release when it is spent, so it can
    /// never become a stop — not even once the stop has been revoked.
    #[test]
    fn a_release_permit_can_never_be_spent_as_a_stop() {
        let mut engine = wind_down_ready();
        let Decision::Allow(permit) = engine.evaluate(&release_with(
            WindDown {
                creation_witness: None,
                owns_session: Fact::ObservedTrue,
                session_reachable: Fact::ObservedFalse,
            },
            "c1",
        )) else {
            panic!("a release of an owned session is allowed");
        };
        // Revoking the *stop* does not touch this permit: it is not a stop.
        revoke_act(
            &mut engine,
            "c1",
            1,
            &verb_act(WindDownVerb::Stop, WindDown::owned_and_reachable()),
        );
        assert_eq!(engine.consume(&permit), Ok(()));
        // Revoking the release does stop it, had it not already been spent.
        let Decision::Allow(second) =
            engine.evaluate(&release_with(WindDown::owned_and_reachable(), "c1"))
        else {
            panic!("expected an allow");
        };
        revoke_act(
            &mut engine,
            "c1",
            1,
            &verb_act(WindDownVerb::Release, WindDown::owned_and_reachable()),
        );
        assert_eq!(engine.consume(&second), Err(Denial::ConsentRevoked));
    }

    /// Silence still refuses first, for each verb, over the facts that verb
    /// actually rests on.
    #[test]
    fn not_observed_refuses_before_anything_else_for_both_verbs() {
        let mut engine = wind_down_ready();
        for verb in [WindDownVerb::Release, WindDownVerb::Stop] {
            let act = verb_act(verb, WindDown::default());
            assert_eq!(
                engine.evaluate(&request(act, Some("c1"), 1)),
                Decision::Deny(Denial::WindDownUnobserved),
                "{verb:?}: nobody looked"
            );
        }
        // A release never consults enforceability, so an unobserved one does
        // not refuse it — unobserved *ownership* still does.
        let half = WindDown {
            creation_witness: None,
            owns_session: Fact::ObservedTrue,
            session_reachable: Fact::NotObserved,
        };
        assert!(matches!(
            engine.evaluate(&release_with(half, "c1")),
            Decision::Allow(_)
        ));
        assert_eq!(
            engine.evaluate(&wind_down_with(half, "c1")),
            Decision::Deny(Denial::WindDownUnobserved)
        );
    }

    // ── Pol9: the stop rule has three legs ──────────────────────────────

    /// Leg 1 is the engine's own, and diagnostic evidence does not arm it. The
    /// case that keeps the legacy path, deliberately: it is the one that shows
    /// the refusal rather than testing something else.
    #[test]
    fn diagnostic_evidence_does_not_arm_a_stop() {
        let mut engine = deliver_ready();
        assert_eq!(
            engine.enforcement_mode(&scope()),
            Some(EnforcementMode::Diagnostic),
            "the legacy accept_enforcement path is diagnostic evidence"
        );
        engine.declare_wind_down(scope(), [session()].into_iter().collect());
        assert_eq!(
            engine.evaluate(&wind_down("c1")),
            Decision::Deny(Denial::WindDownUnenforceable),
            "a scope that never held enforceable evidence cannot end anything"
        );
        // And the caller cannot supply it: these are the most confident facts
        // there are, and leg 1 is still the engine's.
        assert_eq!(
            engine.evaluate(&wind_down_with(WindDown::owned_and_reachable(), "c1")),
            Decision::Deny(Denial::WindDownUnenforceable)
        );
        // A release is unaffected: it does not rest on leg 1's evidence.
        assert!(matches!(
            engine.evaluate(&release_with(WindDown::owned_and_reachable(), "c1")),
            Decision::Allow(_)
        ));
    }

    // ── Pol10: leg 1 is written once ────────────────────────────────────

    /// Leg 1 is "armed when the session was started", so a declaration made
    /// later may never raise it: a diagnostic-only scope must not reach a stop
    /// by declaring, probing, and declaring the same session again.
    #[test]
    fn a_later_declaration_cannot_raise_leg_one() {
        let (mut engine, _clock, _verifier) = booted();
        let verifier = SyntheticVerifier::all(VERIFIER);
        let proof = verify_enforcement(&verifier, &scope(), Platform::Darwin).expect("proof");
        engine.accept_enforcement(proof).expect("installed");
        assert_eq!(
            engine.enforcement_mode(&scope()),
            Some(EnforcementMode::Diagnostic),
            "the legacy accept_enforcement path is diagnostic evidence"
        );
        // Declared while the scope was not armed: this is when the session
        // started.
        engine.declare_wind_down_witnessed(scope(), declared_sessions());
        assert_eq!(
            engine.evaluate(&wind_down("c1")),
            Decision::Deny(Denial::WindDownUnenforceable)
        );

        // A probe needs only a live grant, and arms the scope *now*.
        engine
            .probe_enforcement(&scope(), life())
            .expect("a declared scope with a confining probe is enforceable");
        engine.declare_wind_down_witnessed(scope(), declared_sessions());

        assert_eq!(
            engine.evaluate(&wind_down("c1")),
            Decision::Deny(Denial::WindDownUnenforceable),
            "a later declaration cannot manufacture the authority to stop"
        );
    }

    /// Wave23Review: leg 1 must be write-once for good, not only while the
    /// declaration stands. Declaring the empty set withdraws the record; the
    /// next declaration of the same session must restore what it was first
    /// recorded with, or a diagnostic-only scope reaches a stop by declaring,
    /// withdrawing, arming and declaring again — for a session that started
    /// while nothing was enforced.
    #[test]
    fn a_withdrawal_cannot_let_leg_one_be_manufactured_later() {
        let (mut engine, _clock, _verifier) = booted();
        let verifier = SyntheticVerifier::all(VERIFIER);
        let proof = verify_enforcement(&verifier, &scope(), Platform::Darwin).expect("proof");
        engine.accept_enforcement(proof).expect("installed");
        assert_eq!(
            engine.enforcement_mode(&scope()),
            Some(EnforcementMode::Diagnostic),
            "the legacy accept_enforcement path is diagnostic evidence"
        );

        // The session starts here, while the scope is not armed.
        engine.declare_wind_down_witnessed(scope(), declared_sessions());
        assert_eq!(
            engine.evaluate(&wind_down("c1")),
            Decision::Deny(Denial::WindDownUnenforceable)
        );

        // The withdrawal: declaring the empty set removes the record.
        engine.declare_wind_down(scope(), BTreeSet::new());
        assert_eq!(
            engine.evaluate(&wind_down("c1")),
            Decision::Deny(Denial::WindDownUndeclared),
            "an emptied declaration is a refusal"
        );

        // The scope now gains enforceable evidence, which a probe needs only a
        // live grant for.
        engine
            .probe_enforcement(&scope(), life())
            .expect("a declared scope with a confining probe is enforceable");

        // And the same session is declared again.
        engine.declare_wind_down_witnessed(scope(), declared_sessions());
        assert_eq!(
            engine.evaluate(&wind_down("c1")),
            Decision::Deny(Denial::WindDownUnenforceable),
            "a withdrawal must not let leg 1 be manufactured later"
        );
    }

    /// Wave23Review: a caller-chosen witness proves self-consistency only. The
    /// witness is derived from what the transport observed at creation, so a
    /// re-issued creation cannot wear a declared one, and nothing the caller
    /// invents is a witness at all — there is no constructor over a number.
    #[test]
    fn a_witness_is_derived_from_an_observed_creation_not_chosen() {
        assert_ne!(
            CreationWitness::observed(CREATION_IDENTITY),
            CreationWitness::observed(REISSUED_IDENTITY),
            "a re-issued creation derives a different witness"
        );
        assert_eq!(
            CreationWitness::observed(CREATION_IDENTITY),
            CreationWitness::observed(CREATION_IDENTITY),
            "the same observation derives the same witness, at create and at stop"
        );
        // Nothing to derive from is no witness, not a stand-in.
        assert_eq!(CreationWitness::observed(""), None);
        assert_eq!(CreationWitness::observed("   "), None);
        // And an un-witnessed declaration is refused a stop by name once the
        // scope no longer holds current enforceable evidence.
        let mut engine = wind_down_ready();
        engine.declare_wind_down(scope(), [session()].into_iter().collect());
        engine.withdraw(&scope());
        assert_eq!(
            engine.evaluate(&wind_down_with(WindDown::owned_and_reachable(), "c1")),
            Decision::Deny(Denial::WindDownUnwitnessed)
        );
    }

    /// The same, with the two declarations the other way round: a session
    /// declared while armed keeps its record even if the evidence is gone by
    /// the time it is declared again. Re-declaring is not a re-measurement in
    /// either direction.
    #[test]
    fn a_later_declaration_cannot_lower_leg_one_either() {
        let (mut engine, clock, _verifier) = booted();
        engine
            .probe_enforcement(&scope(), life())
            .expect("enforceable");
        engine.declare_wind_down_witnessed(scope(), declared_sessions());
        clock.advance(LIFETIME_MS);
        assert_eq!(engine.enforcement_mode(&scope()), None, "evidence lapsed");

        engine.declare_wind_down_witnessed(scope(), declared_sessions());
        let Decision::Allow(permit) = engine.evaluate(&wind_down("c1")) else {
            panic!("the session was armed when it started, and that is the record");
        };
        assert_eq!(engine.consume(&permit), Ok(()));
    }

    // ── Pol10: which creation, not merely which name ─────────────────────

    /// The re-issue: a backend hands out the declared id *and* generation for a
    /// different creation. Every leg the declaration can check still holds, so
    /// the witness is the only thing that tells them apart.
    #[test]
    fn a_re_issued_id_and_generation_is_not_the_declared_session() {
        let mut engine = wind_down_ready();
        let facts = WindDown::owned_and_reachable_at(other_witness());
        assert_eq!(
            engine.evaluate(&wind_down_with(facts, "c1")),
            Decision::Deny(Denial::WindDownNotTheSameSession),
            "a re-issued name is not the creation that was declared"
        );
        // It is not the same refusal as an unowned session: the caller owns
        // something, just not this — and the declared creation still passes.
        assert_ne!(
            Decision::Deny(Denial::WindDownNotTheSameSession),
            Decision::Deny(Denial::WindDownNotOwned)
        );
        assert!(matches!(
            engine.evaluate(&wind_down("c1")),
            Decision::Allow(_)
        ));
    }

    /// Not having re-stated the witness is its own answer, and it is not a
    /// mismatch. A release is unaffected: it destroys nothing.
    #[test]
    fn a_witnessed_declaration_requires_the_witness_back() {
        let mut engine = wind_down_ready();
        assert_eq!(
            engine.evaluate(&wind_down_with(WindDown::owned_and_reachable(), "c1")),
            Decision::Deny(Denial::WindDownUnwitnessed)
        );
        assert!(matches!(
            engine.evaluate(&release_with(WindDown::owned_and_reachable(), "c1")),
            Decision::Allow(_)
        ));
        assert!(matches!(
            engine.evaluate(&release_with(
                WindDown::owned_and_reachable_at(other_witness()),
                "c1"
            )),
            Decision::Allow(_)
        ));
    }

    /// An un-witnessed declaration is still stoppable while the scope holds
    /// current enforceable evidence — a live boundary around this very session
    /// — and not once that evidence is gone, which is exactly when the record
    /// is all leg 1 has left.
    #[test]
    fn an_unwitnessed_declaration_is_stoppable_only_while_the_evidence_is_live() {
        let (mut engine, clock, _verifier) = booted();
        engine
            .probe_enforcement(&scope(), life())
            .expect("enforceable");
        engine.declare_wind_down(scope(), [session()].into_iter().collect());

        let unwitnessed = WindDown::owned_and_reachable();
        let Decision::Allow(permit) = engine.evaluate(&wind_down_with(unwitnessed, "c1")) else {
            panic!("a live boundary is itself the check the witness replaces");
        };
        assert_eq!(engine.consume(&permit), Ok(()));

        clock.advance(LIFETIME_MS);
        assert_eq!(engine.enforcement_mode(&scope()), None, "evidence lapsed");
        assert_eq!(
            engine.evaluate(&wind_down_with(unwitnessed, "c1")),
            Decision::Deny(Denial::WindDownUnwitnessed),
            "with the evidence gone, nothing else would notice a re-issue"
        );
        // Still not stranded in the safe direction.
        assert!(matches!(
            engine.evaluate(&release_with(unwitnessed, "c1")),
            Decision::Allow(_)
        ));
    }

    // ── Pol10: confirm-stop is its own verb ──────────────────────────────

    /// A confirm-stop sends nothing, so leg 3 is never consulted: a session
    /// that has gone quiet is exactly the one whose stop needs settling.
    #[test]
    fn a_confirm_stop_needs_the_first_two_legs_and_never_the_third() {
        let mut engine = wind_down_ready();
        let Decision::Allow(permit) = engine.evaluate(&confirm_stop("c1")) else {
            panic!("an owned, armed, witnessed session must be confirmable");
        };
        assert_eq!(permit.capability(), Capability::ProcessStop);
        assert_eq!(engine.consume(&permit), Ok(()));
        // Even observed *un*reachable, which refuses a stop.
        let quiet = WindDown {
            owns_session: Fact::ObservedTrue,
            session_reachable: Fact::ObservedFalse,
            creation_witness: Some(witness()),
        };
        assert!(matches!(
            engine.evaluate(&request(
                verb_act(WindDownVerb::ConfirmStop, quiet),
                Some("c1"),
                1
            )),
            Decision::Allow(_)
        ));
        assert_eq!(
            engine.evaluate(&wind_down_with(quiet, "c1")),
            Decision::Deny(Denial::WindDownUnreachable),
            "the same facts refuse the verb that transmits"
        );
    }

    /// Each leg a confirm-stop does rest on, refused alone and by its own name.
    #[test]
    fn each_leg_of_the_confirm_stop_rule_refuses_alone() {
        // Leg 1 — never armed when the session started.
        let mut unarmed = deliver_ready();
        unarmed.declare_wind_down_witnessed(scope(), declared_sessions());
        assert_eq!(
            unarmed.evaluate(&confirm_stop("c1")),
            Decision::Deny(Denial::WindDownUnenforceable)
        );

        // Leg 2 — not owned now, and separately not observed at all.
        let mut engine = wind_down_ready();
        for (owns, expected) in [
            (Fact::ObservedFalse, Denial::WindDownNotOwned),
            (Fact::NotObserved, Denial::WindDownUnobserved),
        ] {
            let facts = WindDown {
                owns_session: owns,
                session_reachable: Fact::NotObserved,
                creation_witness: Some(witness()),
            };
            assert_eq!(
                engine.evaluate(&request(
                    verb_act(WindDownVerb::ConfirmStop, facts),
                    Some("c1"),
                    1
                )),
                Decision::Deny(expected)
            );
        }

        // Undeclared at all, and the re-issued creation.
        let mut undeclared = armed_ready();
        assert_eq!(
            undeclared.evaluate(&confirm_stop("c1")),
            Decision::Deny(Denial::WindDownUndeclared)
        );
        let reissued = WindDown {
            owns_session: Fact::ObservedTrue,
            session_reachable: Fact::NotObserved,
            creation_witness: Some(other_witness()),
        };
        assert_eq!(
            engine.evaluate(&request(
                verb_act(WindDownVerb::ConfirmStop, reissued),
                Some("c1"),
                1
            )),
            Decision::Deny(Denial::WindDownNotTheSameSession)
        );
    }

    /// A confirm-stop has its own consent target, so no answer about one act is
    /// an answer about the other — in either direction. Three acts, three
    /// targets, no borrowing.
    #[test]
    fn a_confirm_stop_consent_and_a_stop_consent_never_answer_for_each_other() {
        let confirm_act = verb_act(
            WindDownVerb::ConfirmStop,
            WindDown::owned_and_reachable_at(witness()),
        );
        let stop_act = verb_act(
            WindDownVerb::Stop,
            WindDown::owned_and_reachable_at(witness()),
        );
        let release_act = verb_act(
            WindDownVerb::Release,
            WindDown::owned_and_reachable_at(witness()),
        );
        assert_eq!(
            confirm_act.consent_target(),
            format!("{CONFIRM_STOP_TARGET_PREFIX}provider-a")
        );
        assert_ne!(confirm_act.consent_target(), stop_act.consent_target());
        assert_ne!(confirm_act.consent_target(), release_act.consent_target());

        // A refused stop does not refuse the confirmation of one.
        let mut engine = wind_down_ready();
        revoke_act(&mut engine, "c1", 1, &stop_act);
        assert_eq!(
            engine.evaluate(&wind_down("c1")),
            Decision::Deny(Denial::ConsentRevoked)
        );
        assert!(matches!(
            engine.evaluate(&confirm_stop("c1")),
            Decision::Allow(_)
        ));

        // And a refused confirmation does not refuse the stop, nor a release.
        let mut engine = wind_down_ready();
        revoke_act(&mut engine, "c1", 1, &confirm_act);
        assert_eq!(
            engine.evaluate(&confirm_stop("c1")),
            Decision::Deny(Denial::ConsentRevoked)
        );
        assert!(matches!(
            engine.evaluate(&wind_down("c1")),
            Decision::Allow(_)
        ));
        assert!(matches!(
            engine.evaluate(&release_with(
                WindDown::owned_and_reachable_at(witness()),
                "c1"
            )),
            Decision::Allow(_)
        ));
    }

    /// A confirm-stop permit is a confirm-stop and nothing else: the verb is
    /// recorded, so spending re-checks the same statement.
    #[test]
    fn a_confirm_stop_permit_is_not_spendable_as_a_stop() {
        let mut engine = wind_down_ready();
        let Decision::Allow(permit) = engine.evaluate(&confirm_stop("c1")) else {
            panic!("expected an allow");
        };
        assert_eq!(
            permit.target(),
            "provider-a",
            "the target is the tool; the verbs are told apart by the record"
        );
        assert_eq!(engine.consume(&permit), Ok(()));
        assert_eq!(engine.consume(&permit), Err(Denial::PermitAlreadyUsed));
    }

    /// A tool named with the confirm-stop prefix is refused, like every other
    /// act's target prefix.
    #[test]
    fn a_tool_named_with_the_confirm_stop_prefix_is_not_declared() {
        let mut engine = PolicyEngine::new(Platform::Darwin, [verifier_id()]);
        let reserved = format!("{CONFIRM_STOP_TARGET_PREFIX}x");
        let report = engine.declare(
            scope(),
            Grant {
                tools: [reserved.clone()].into_iter().collect(),
                ..grant()
            },
        );
        assert_eq!(report.rejected, vec![reserved]);
        assert!(engine.grant_for(&scope()).is_none());
    }

    /// Both routes by which a proof goes away: it expires, or the scope is
    /// withdrawn. In each the stop is still allowed and still spendable — that
    /// is the whole point of the rule.
    #[test]
    fn a_stop_survives_both_an_expired_proof_and_a_withdrawal() {
        // Route 1 — the evidence expires.
        let (mut engine, clock, _verifier) = booted();
        engine
            .probe_enforcement(&scope(), life())
            .expect("enforceable");
        engine.declare_wind_down_witnessed(scope(), declared_sessions());
        clock.advance(LIFETIME_MS);
        assert_eq!(engine.enforcement_mode(&scope()), None, "evidence lapsed");
        let Decision::Allow(permit) = engine.evaluate(&wind_down("c1")) else {
            panic!("an expired proof must not strand the session");
        };
        assert_eq!(engine.consume(&permit), Ok(()));

        // Route 2 — the scope is withdrawn.
        let mut engine = wind_down_ready();
        engine.withdraw(&scope());
        let Decision::Allow(permit) = engine.evaluate(&wind_down("c1")) else {
            panic!("a withdrawal must not strand the session");
        };
        assert_eq!(engine.consume(&permit), Ok(()));
    }

    /// Each leg refuses on its own, with its own reason, while the other two
    /// hold. Three cases, one per leg.
    #[test]
    fn each_leg_of_the_stop_rule_refuses_alone() {
        // Leg 1 alone: armed only diagnostically, ownership and reachability
        // both observed true. Covered above; asserted here as the triple.
        let mut unarmed = deliver_ready();
        unarmed.declare_wind_down(scope(), [session()].into_iter().collect());
        assert_eq!(
            unarmed.evaluate(&wind_down("c1")),
            Decision::Deny(Denial::WindDownUnenforceable)
        );

        // Leg 2 alone: armed enforceable, reachable, ownership observed false.
        let mut engine = wind_down_ready();
        assert_eq!(
            engine.evaluate(&wind_down_with(
                WindDown {
                    creation_witness: None,
                    owns_session: Fact::ObservedFalse,
                    session_reachable: Fact::ObservedTrue,
                },
                "c1"
            )),
            Decision::Deny(Denial::WindDownNotOwned)
        );

        // Leg 3 alone: armed enforceable, owned, session observed unreachable.
        assert_eq!(
            engine.evaluate(&wind_down_with(
                WindDown {
                    creation_witness: None,
                    owns_session: Fact::ObservedTrue,
                    session_reachable: Fact::ObservedFalse,
                },
                "c1"
            )),
            Decision::Deny(Denial::WindDownUnreachable)
        );

        // All three legs together: allowed.
        assert!(matches!(
            engine.evaluate(&wind_down("c1")),
            Decision::Allow(_)
        ));
    }

    /// A wind-down permit is single-use and re-judged on spending, against the
    /// same facts it was issued for.
    #[test]
    fn a_wind_down_permit_is_single_use_and_rejudged() {
        let mut engine = wind_down_ready();
        let Decision::Allow(permit) = engine.evaluate(&wind_down("c1")) else {
            panic!("owned and enforceable should be allowed");
        };
        let second = engine.evaluate(&wind_down("c1"));
        // Taking the declaration away between issue and use stops the effect.
        engine.declare_wind_down(scope(), BTreeSet::new());
        // Changed expectation (pol7: `OutsideGrant`).
        assert_eq!(engine.consume(&permit), Err(Denial::WindDownUndeclared));
        let Decision::Allow(second) = second else {
            panic!("a second evaluation should also be allowed");
        };
        engine.declare_wind_down(scope(), [session()].into_iter().collect());
        assert_eq!(engine.consume(&second), Ok(()));
        assert_eq!(engine.consume(&second), Err(Denial::PermitAlreadyUsed));
    }

    /// A declaration that rejects a name must say so. Today the caller learns
    /// nothing until an `OutsideGrant` at evaluate time, and cannot tell a
    /// typo from a rejected name.
    #[test]
    fn a_declaration_reports_the_names_it_did_not_accept() {
        let mut engine = PolicyEngine::new(Platform::Darwin, [verifier_id()]);
        let reserved = format!("{DELIVER_TARGET_PREFIX}x");
        let report = engine.declare(
            scope(),
            Grant {
                tools: [reserved.clone(), "provider-a".to_string()]
                    .into_iter()
                    .collect(),
                ..grant()
            },
        );
        assert_eq!(
            report.rejected,
            vec![reserved.clone()],
            "the declaration must name what it did not accept"
        );
        assert!(
            !report.accepted(),
            "a rejecting declaration is not accepted"
        );
        // Nothing is half-declared: with a name rejected, no grant is in
        // place at all, so the scope fails closed rather than part-armed.
        assert!(engine.grant_for(&scope()).is_none());
        let verifier = SyntheticVerifier::all(VERIFIER);
        let proof = verify_enforcement(&verifier, &scope(), Platform::Darwin).expect("proof");
        assert!(engine.accept_enforcement(proof).is_err());

        // A clean declaration reports nothing and declares everything.
        let report = engine.declare(scope(), grant());
        assert!(report.accepted());
        assert!(report.rejected.is_empty());
        assert_eq!(engine.grant_for(&scope()), Some(&grant()));
    }

    /// Every declaration that can reject a name reports the same way. The
    /// wind-down declaration is deliberately untouched in this cut.
    #[test]
    fn a_delivery_declaration_reports_rejected_names_too() {
        let mut engine = engine_ready();
        let reserved = format!("{WIND_DOWN_TARGET_PREFIX}x");
        let report = engine.declare_delivery(
            scope(),
            [reserved.clone(), "provider-a".to_string()]
                .into_iter()
                .collect(),
        );
        assert_eq!(report.rejected, vec![reserved]);
        assert!(!report.accepted());
        assert!(
            engine.delivery_tools(&scope()).is_none(),
            "nothing is half-declared"
        );

        let report =
            engine.declare_delivery(scope(), ["provider-a".to_string()].into_iter().collect());
        assert!(report.accepted());
        assert_eq!(engine.delivery_tools(&scope()).map(BTreeSet::len), Some(1));
    }

    // ── Pol7: every capability is act-aware ─────────────────────────────

    /// One target string covered by every capability at once, which is what
    /// makes the crossing visible at all.
    fn crossing_grant() -> Grant {
        Grant {
            read_roots: ["/x".to_string()].into_iter().collect(),
            write_roots: ["/x".to_string()].into_iter().collect(),
            tools: ["/x".to_string()].into_iter().collect(),
            hosts: ["/x".to_string()].into_iter().collect(),
            outbox: Some("/x".to_string()),
        }
    }

    fn crossing_engine() -> PolicyEngine {
        let mut engine = PolicyEngine::new(Platform::Darwin, [verifier_id()]);
        assert!(engine.declare(scope(), crossing_grant()).accepted());
        let verifier = SyntheticVerifier::all(VERIFIER);
        let proof = verify_enforcement(&verifier, &scope(), Platform::Darwin).expect("proof");
        engine.accept_enforcement(proof).expect("installed");
        engine
    }

    /// The three consent-bearing acts that can share a target string.
    fn crossing_acts() -> [Action; 3] {
        [
            Action::Write { path: "/x".into() },
            Action::Spawn { tool: "/x".into() },
            Action::Egress { host: "/x".into() },
        ]
    }

    /// An approval recorded for one act must not answer another act at the
    /// same target, in either direction, for any pair the types allow.
    #[test]
    fn no_act_blind_approval_answers_another_act_at_the_same_target() {
        for approved in crossing_acts() {
            for asked in crossing_acts() {
                if approved == asked {
                    continue;
                }
                let mut engine = crossing_engine();
                // Recorded the old, act-blind way, at the shared target.
                approve(&mut engine, "c1", 1, "/x", "user");
                let decision = engine.evaluate(&request(asked.clone(), Some("c1"), 1));
                assert!(
                    matches!(decision, Decision::AwaitingApproval(_)),
                    "an approval for {:?} answered {:?}: {decision:?}",
                    approved.capability(),
                    asked.capability()
                );
            }
        }
    }

    /// The act-blind fallback answers nothing, for every capability.
    #[test]
    fn the_act_blind_fallback_answers_no_capability() {
        let mut engine = crossing_engine();
        approve(&mut engine, "c1", 1, "/x", "user");
        for action in crossing_acts() {
            assert_eq!(
                engine
                    .consent_mut()
                    .state_for(&ActKey::for_action(&action, "c1", 1)),
                None,
                "{:?} was answered by an act-blind record",
                action.capability()
            );
        }
        // The record is still there, and still readable as what it is.
        assert!(engine
            .consent_mut()
            .state(&ConsentKey {
                change: "c1".into(),
                revision: 1,
                target: "/x".into(),
            })
            .is_some());
    }

    /// Act-aware recording answers its own act and only its own act.
    #[test]
    fn an_act_aware_approval_answers_exactly_its_own_act() {
        for approved in crossing_acts() {
            let mut engine = crossing_engine();
            approve_act(&mut engine, "c1", 1, &approved, "user");
            let decision = engine.evaluate(&request(approved.clone(), Some("c1"), 1));
            assert!(
                matches!(decision, Decision::Allow(_)),
                "{:?} was not answered by its own approval: {decision:?}",
                approved.capability()
            );
            for asked in crossing_acts() {
                if asked == approved {
                    continue;
                }
                assert!(
                    matches!(
                        engine.evaluate(&request(asked.clone(), Some("c1"), 1)),
                        Decision::AwaitingApproval(_)
                    ),
                    "{:?} answered {:?}",
                    approved.capability(),
                    asked.capability()
                );
            }
        }
    }

    /// A refusal or revocation still blocks everything it covered, recorded
    /// either way: the change-wide block is untouched by this cut.
    #[test]
    fn a_blocked_change_still_blocks_every_act_it_covered() {
        for blocking in [ConsentState::Refused, ConsentState::Revoked] {
            // Recorded the act-blind way.
            let mut engine = crossing_engine();
            engine.consent_mut().record(
                ConsentKey {
                    change: "c1".into(),
                    revision: 1,
                    target: "/x".into(),
                },
                blocking.clone(),
            );
            let expected = match blocking {
                ConsentState::Revoked => Denial::ConsentRevoked,
                _ => Denial::ConsentRefused,
            };
            for action in crossing_acts() {
                assert_eq!(
                    engine.evaluate(&request(action.clone(), Some("c1"), 1)),
                    Decision::Deny(expected),
                    "act-blind {blocking:?} stopped covering {:?}",
                    action.capability()
                );
            }
            // And recorded the act-aware way.
            let mut engine = crossing_engine();
            engine.consent_mut().record_for(
                ActKey::for_action(&Action::Write { path: "/x".into() }, "c1", 1),
                blocking.clone(),
            );
            for action in crossing_acts() {
                assert_eq!(
                    engine.evaluate(&request(action.clone(), Some("c1"), 1)),
                    Decision::Deny(expected),
                    "act-aware {blocking:?} stopped covering {:?}",
                    action.capability()
                );
            }
        }
    }

    /// Every action states its own answer to "does this need a decision".
    #[test]
    fn needs_consent_is_stated_per_action() {
        assert!(!Action::Read { path: "/in".into() }.needs_consent());
        assert!(!Action::Report {
            outbox: "/out".into()
        }
        .needs_consent());
        assert!(Action::Write {
            path: "/out".into()
        }
        .needs_consent());
        assert!(Action::Spawn { tool: "t".into() }.needs_consent());
        assert!(Action::Deliver { tool: "t".into() }.needs_consent());
        assert!(Action::Egress { host: "h".into() }.needs_consent());
        assert!(!verb_act(WindDownVerb::Stop, WindDown::owned_and_reachable()).needs_consent());
        assert!(!verb_act(WindDownVerb::Release, WindDown::owned_and_reachable()).needs_consent());
    }

    /// External-send coverage is untouched by any of this.
    #[test]
    fn egress_and_report_coverage_are_unaffected() {
        let mut engine = deliver_ready();
        approve_egress(&mut engine, "c1", 1, "provider-a.invalid", "user");
        assert!(matches!(
            engine.evaluate(&request(
                Action::Egress {
                    host: "provider-a.invalid".into()
                },
                Some("c1"),
                1
            )),
            Decision::Allow(_)
        ));
        assert_eq!(
            Action::Egress { host: "h".into() }.consent_target(),
            "h",
            "every pre-existing action keeps its exact consent target"
        );
    }

    /// The same worker, dressed up: padding or a different case is the same
    /// actor and must meet the same refusal.
    #[test]
    fn self_approval_survives_padding_and_case() {
        let write = || {
            request(
                Action::Write {
                    path: "/out/policy.rs".into(),
                },
                Some("c1"),
                1,
            )
        };
        for approver in [
            " r75guards2-1 ",
            "R75GUARDS2-1",
            "\u{a0}r75guards2-1\t",
            "CODER",
            " coder ",
        ] {
            let mut engine = engine_ready();
            approve_write(&mut engine, "c1", 1, "/out/policy.rs", approver);
            assert_eq!(
                engine.evaluate(&write()),
                Decision::Deny(Denial::SelfApproval),
                "{approver:?} is the requester"
            );
        }
    }

    /// A blank approver approves nothing.
    #[test]
    fn a_blank_approver_is_refused() {
        for approver in ["", " ", "\t\u{a0} "] {
            let mut engine = engine_ready();
            approve_write(&mut engine, "c1", 1, "/out/policy.rs", approver);
            assert_eq!(
                engine.evaluate(&request(
                    Action::Write {
                        path: "/out/policy.rs".into(),
                    },
                    Some("c1"),
                    1,
                )),
                Decision::Deny(Denial::SelfApproval),
                "{approver:?} is nobody"
            );
        }
    }

    /// And the rule only ever refuses more: a genuinely different approver is
    /// still accepted, and two different actors do not become one.
    #[test]
    fn a_different_approver_is_still_accepted() {
        let mut engine = engine_ready();
        approve_write(&mut engine, "c1", 1, "/out/policy.rs", " Reviewer-1 ");
        assert!(matches!(
            engine.evaluate(&request(
                Action::Write {
                    path: "/out/policy.rs".into(),
                },
                Some("c1"),
                1,
            )),
            Decision::Allow(_)
        ));
    }

    /// Evidence must come from a trusted verifier and be bound to this scope.
    #[test]
    fn enforcement_evidence_must_be_trusted_and_scope_bound() {
        let mut engine = PolicyEngine::new(Platform::Darwin, [verifier_id()]);
        assert!(engine.declare(scope(), grant()).accepted());

        let impostor = SyntheticVerifier::all("worker-says-so");
        let forged = verify_enforcement(&impostor, &scope(), Platform::Darwin).unwrap();
        assert_eq!(
            engine.accept_enforcement(forged),
            Err(Denial::EnforcementUnverified)
        );

        let mut foreign = scope();
        foreign.sid = "someone-else".into();
        let trusted = SyntheticVerifier::all(VERIFIER);
        let elsewhere = verify_enforcement(&trusted, &foreign, Platform::Darwin).unwrap();
        assert_eq!(
            engine.accept_enforcement(elsewhere),
            Err(Denial::UnknownScope)
        );

        let read = request(
            Action::Read {
                path: "/in/spec.md".into(),
            },
            None,
            1,
        );
        assert_eq!(
            engine.evaluate(&read),
            Decision::Deny(Denial::EnforcementUnverified)
        );
    }

    /// B1: evidence minted for another *supported* platform is refused, and
    /// therefore unlocks nothing. A seccomp probe is not evidence that Seatbelt
    /// confines anything, so the engine binds a proof to its own host and not
    /// merely to "some supported host".
    #[test]
    fn enforcement_evidence_must_match_the_engine_platform() {
        let mut engine = PolicyEngine::new(Platform::Darwin, [verifier_id()]);
        assert!(engine.declare(scope(), grant()).accepted());

        let verifier = SyntheticVerifier::all(VERIFIER);
        let foreign = verify_enforcement(&verifier, &scope(), Platform::Linux)
            .expect("Linux is supported, so a proof is minted for it");
        assert_eq!(
            engine.accept_enforcement(foreign),
            Err(Denial::EnforcementPlatformMismatch)
        );

        // Refused means not stored: the read gate still finds no evidence.
        let read = request(
            Action::Read {
                path: "/in/spec.md".into(),
            },
            None,
            1,
        );
        assert_eq!(
            engine.evaluate(&read),
            Decision::Deny(Denial::EnforcementUnverified)
        );

        // The same flow with host-platform evidence still works — the fix binds
        // the platform, it does not break acceptance.
        let native = verify_enforcement(&verifier, &scope(), Platform::Darwin).unwrap();
        engine
            .accept_enforcement(native)
            .expect("a matching proof is accepted");
        assert!(matches!(engine.evaluate(&read), Decision::Allow(_)));
    }

    /// Partial enforcement: a boundary verified for reads does not unlock
    /// writes, tools or egress.
    #[test]
    fn partial_enforcement_covers_only_what_was_probed() {
        let mut engine = PolicyEngine::new(Platform::Darwin, [verifier_id()]);
        assert!(engine.declare(scope(), grant()).accepted());
        let partial = SyntheticVerifier::new(VERIFIER, &[Capability::FilesystemRead]);
        engine
            .accept_enforcement(verify_enforcement(&partial, &scope(), Platform::Darwin).unwrap())
            .unwrap();

        let read = request(
            Action::Read {
                path: "/in/spec.md".into(),
            },
            None,
            1,
        );
        assert!(matches!(engine.evaluate(&read), Decision::Allow(_)));

        approve_write(&mut engine, "c1", 1, "/out/policy.rs", "user");
        let write = request(
            Action::Write {
                path: "/out/policy.rs".into(),
            },
            Some("c1"),
            1,
        );
        assert_eq!(
            engine.evaluate(&write),
            Decision::Deny(Denial::EnforcementUnverified)
        );
    }

    /// A consent-bearing action with no change id is stale, never implicit.
    #[test]
    fn missing_change_id_is_not_implicit_consent() {
        let mut engine = engine_ready();
        let write = request(
            Action::Write {
                path: "/out/policy.rs".into(),
            },
            None,
            1,
        );
        assert_eq!(
            engine.evaluate(&write),
            Decision::Deny(Denial::ConsentStale)
        );
    }

    // -- C07/C08 · permit lifetime (EpochRed.md, Freshness.md) -------------

    /// Issues one read permit from a ready engine.
    fn read_permit(engine: &mut PolicyEngine) -> Permit {
        let read = request(
            Action::Read {
                path: "/in/spec.md".into(),
            },
            None,
            1,
        );
        match engine.evaluate(&read) {
            Decision::Allow(permit) => permit,
            other => panic!("expected an allow, got {other:?}"),
        }
    }

    /// Accepts a fresh proof for `scope()` from a fresh probe of the same
    /// boundary — equivalent evidence, newly obtained.
    fn reprobe(engine: &mut PolicyEngine) {
        let verifier = SyntheticVerifier::all(VERIFIER);
        let proof = verify_enforcement(&verifier, &scope(), Platform::Darwin)
            .expect("supported platform with a confining probe yields a proof");
        engine
            .accept_enforcement(proof)
            .expect("replacing a scope's proof is allowed");
    }

    /// EpochRed target 1, tightened to the exact variant: re-arming a scope
    /// with equivalent authority must not revive a permit from before it.
    #[test]
    fn a_permit_does_not_survive_a_withdraw_and_redeclare() {
        let mut engine = engine_ready();
        let stale = read_permit(&mut engine);
        engine.withdraw(&scope());
        assert!(engine.declare(scope(), grant()).accepted());
        reprobe(&mut engine);
        assert_eq!(
            engine.consume(&stale),
            Err(Denial::AuthoritySuperseded),
            "equivalent authority rebuilt since is not the authority this permit was issued under"
        );
        // And the re-armed scope is genuinely usable: the fix refuses the old
        // permit, it does not refuse everything.
        let fresh = read_permit(&mut engine);
        assert_eq!(engine.consume(&fresh), Ok(()));
    }

    /// EpochRed target 2, tightened. A re-probe replaces the evidence; a
    /// permit issued against the previous probe is not spent on the new one.
    #[test]
    fn a_permit_does_not_survive_replacement_of_its_evidence() {
        let mut engine = engine_ready();
        let stale = read_permit(&mut engine);
        reprobe(&mut engine);
        assert_eq!(engine.consume(&stale), Err(Denial::AuthoritySuperseded));
    }

    /// Freshness.md's clone-replay variant: retaining a proof and re-accepting
    /// it later is still a change of authority, with no new probe involved.
    #[test]
    fn re_accepting_a_retained_proof_also_supersedes_old_permits() {
        let verifier = SyntheticVerifier::all(VERIFIER);
        let mut engine = PolicyEngine::new(Platform::Darwin, [verifier_id()]);
        assert!(engine.declare(scope(), grant()).accepted());
        let proof = verify_enforcement(&verifier, &scope(), Platform::Darwin).expect("a proof");
        engine.accept_enforcement(proof.clone()).expect("accepted");
        let before = verifier.probes();
        let stale = read_permit(&mut engine);

        engine.withdraw(&scope());
        assert!(engine.declare(scope(), grant()).accepted());
        // Strengthened (EpochQA.md residual, EpochReview.md residual 1). The
        // epoch version of this test recorded that re-accepting the retained
        // proof was *allowed* and only the permit died; that evidence is
        // preserved unchanged in `out/epoch`. Here the installation itself must
        // be refused: an acceptance is one use of the evidence, and a clone is
        // the same evidence, so there is no second installation of it.
        let reinstalled = engine.accept_enforcement(proof);
        assert_eq!(
            reinstalled,
            Err(Denial::EnforcementAlreadyInstalled),
            "a retained proof must not be installable a second time"
        );
        assert_eq!(
            verifier.probes(),
            before,
            "no new probe happened — which is exactly why this must be refused"
        );
        // And the permit from before the withdrawal is still dead, now because
        // the scope has no accepted evidence at all.
        assert!(
            engine.consume(&stale).is_err(),
            "a permit issued before the withdrawal must never spend"
        );
    }

    /// EpochRed target 3, tightened. Identical configuration is not identity.
    #[test]
    fn a_permit_is_not_portable_to_another_engine() {
        let mut issuing = engine_ready();
        let permit = read_permit(&mut issuing);
        let mut elsewhere = engine_ready();
        assert_eq!(
            elsewhere.consume(&permit),
            Err(Denial::AuthoritySuperseded),
            "a permit names its issuer, so another engine cannot spend it"
        );
        // The permit was refused, not consumed: its own engine can still spend
        // it. A failed replay elsewhere must not burn the real authorisation.
        assert_eq!(issuing.consume(&permit), Ok(()));
    }

    /// EpochRed target 4: single use is a property of the permit, so carrying
    /// a spent one elsewhere reads as spent there too.
    #[test]
    fn a_spent_permit_is_spent_everywhere() {
        let mut issuing = engine_ready();
        let permit = read_permit(&mut issuing);
        assert_eq!(issuing.consume(&permit), Ok(()));
        let mut elsewhere = engine_ready();
        assert_eq!(elsewhere.consume(&permit), Err(Denial::PermitAlreadyUsed));
    }

    /// A permit cannot be duplicated at all: `Permit` is no longer `Clone`, so
    /// the copy this case used to make does not compile. What is left to assert
    /// is that the one permit spends exactly once — the property the clone was
    /// standing in for.
    #[test]
    fn a_permit_spends_exactly_once_and_cannot_be_duplicated() {
        let mut engine = engine_ready();
        let permit = read_permit(&mut engine);
        assert_eq!(engine.consume(&permit), Ok(()));
        assert_eq!(engine.consume(&permit), Err(Denial::PermitAlreadyUsed));
    }

    /// Two permits issued independently are never equal, even for the same
    /// action in the same scope: each is its own single use.
    #[test]
    fn independently_issued_permits_are_distinct() {
        let mut engine = engine_ready();
        let first = read_permit(&mut engine);
        let second = read_permit(&mut engine);
        assert_ne!(first, second);
    }
    // -- C07 · a proof installs exactly once (EpochQA.md, EpochReview.md) ---

    /// Mints a proof for `scope()` from `verifier`, asserting a probe ran.
    fn minted(verifier: &SyntheticVerifier) -> EnforcementProof {
        let before = verifier.probes();
        let proof = verify_enforcement(verifier, &scope(), Platform::Darwin)
            .expect("a confined capability set must mint a proof");
        assert_eq!(
            verifier.probes(),
            before + 1,
            "the proof must come from an actual probe, not from the caller"
        );
        proof
    }

    /// An engine with `scope()` declared but no evidence accepted yet.
    fn engine_declared() -> PolicyEngine {
        let mut engine = PolicyEngine::new(Platform::Darwin, [verifier_id()]);
        assert!(engine.declare(scope(), grant()).accepted());
        engine
    }

    /// EpochReview.md residual 1 / EpochQA.md residual, as a requirement now:
    /// a retained clone must not arm a brand-new engine that never probed.
    #[test]
    fn a_proof_clone_cannot_arm_a_second_engine_that_never_probed() {
        let verifier = SyntheticVerifier::all(VERIFIER);
        let proof = minted(&verifier);
        let retained = proof.clone();

        let mut a = engine_declared();
        a.accept_enforcement(proof)
            .expect("A accepts its own proof");

        let mut b = engine_declared();
        let installed = b.accept_enforcement(retained);
        assert_eq!(
            installed,
            Err(Denial::EnforcementAlreadyInstalled),
            "a clone of evidence already installed at A must not arm B"
        );
        assert_eq!(
            verifier.probes(),
            1,
            "B probed nothing: the count is still A's single probe"
        );
        // With nothing accepted, B cannot issue anything for the scope either.
        let read = request(
            Action::Read {
                path: "/in/spec.md".into(),
            },
            None,
            1,
        );
        assert_eq!(
            b.evaluate(&read),
            Decision::Deny(Denial::EnforcementUnverified),
            "an engine that never probed must not judge on borrowed evidence"
        );
    }
    /// A clone must not re-arm a scope after withdraw + redeclare, and the
    /// permits from before the withdrawal stay dead.
    #[test]
    fn a_proof_clone_cannot_rearm_a_scope_after_withdraw_and_redeclare() {
        let verifier = SyntheticVerifier::all(VERIFIER);
        let proof = minted(&verifier);
        let retained = proof.clone();
        let mut engine = engine_declared();
        engine.accept_enforcement(proof).expect("first install");
        let stale = read_permit(&mut engine);

        engine.withdraw(&scope());
        assert!(engine.declare(scope(), grant()).accepted());
        let reinstalled = engine.accept_enforcement(retained);
        assert_eq!(
            reinstalled,
            Err(Denial::EnforcementAlreadyInstalled),
            "re-arming with already-installed evidence must be refused"
        );
        assert_eq!(verifier.probes(), 1, "no new probe happened");
        assert!(engine.consume(&stale).is_err(), "the old permit stays dead");
    }

    /// A clone must not displace evidence from a newer probe.
    #[test]
    fn a_proof_clone_cannot_replace_a_fresh_proof() {
        let verifier = SyntheticVerifier::all(VERIFIER);
        let first = minted(&verifier);
        let retained = first.clone();
        let mut engine = engine_declared();
        engine.accept_enforcement(first).expect("first install");

        // A genuine re-probe replaces the evidence. That must keep working.
        let second = minted(&verifier);
        engine
            .accept_enforcement(second)
            .expect("a fresh probe may replace a scope's evidence");
        let fresh = read_permit(&mut engine);

        let displaced = engine.accept_enforcement(retained);
        assert_eq!(
            displaced,
            Err(Denial::EnforcementAlreadyInstalled),
            "a retained clone must not displace newer evidence"
        );
        assert_eq!(verifier.probes(), 2, "exactly the two real probes");
        // The permit issued under the current evidence is unaffected: the
        // refusal must not disturb a live, correctly issued authorisation.
        assert_eq!(engine.consume(&fresh), Ok(()));
    }

    /// The cost check: a genuinely new probe still arms a scope, before and
    /// after a re-arm, and its permit spends normally.
    #[test]
    fn a_new_probe_still_arms_a_scope() {
        let verifier = SyntheticVerifier::all(VERIFIER);
        let mut engine = engine_declared();
        engine
            .accept_enforcement(minted(&verifier))
            .expect("fresh evidence installs");
        let first = read_permit(&mut engine);
        assert_eq!(engine.consume(&first), Ok(()));

        engine.withdraw(&scope());
        assert!(engine.declare(scope(), grant()).accepted());
        engine
            .accept_enforcement(minted(&verifier))
            .expect("a fresh probe re-arms the scope");
        let second = read_permit(&mut engine);
        assert_eq!(engine.consume(&second), Ok(()));
        assert_eq!(verifier.probes(), 2, "one real probe per arming");
    }
    // -- C07 · first-use authority: engine-owned, bounded, revocable --------

    /// A deterministic clock. Tests move time explicitly; nothing sleeps.
    #[derive(Clone)]
    struct TestClock(std::rc::Rc<std::cell::Cell<u64>>);

    impl TestClock {
        fn new() -> Self {
            Self(std::rc::Rc::new(std::cell::Cell::new(0)))
        }
        fn advance(&self, ms: u64) {
            self.0.set(self.0.get() + ms);
        }
        /// Deliberately non-monotonic, to test that the engine does not trust
        /// a clock that goes backwards.
        fn rewind(&self, ms: u64) {
            self.0.set(self.0.get().saturating_sub(ms));
        }
    }

    impl MonotonicClock for TestClock {
        fn now_ms(&self) -> u64 {
            self.0.get()
        }
    }

    const LIFETIME_MS: u64 = 5_000;

    fn life() -> Lifetime {
        Lifetime::from_millis(LIFETIME_MS).expect("a non-zero lifetime")
    }

    /// A prober the engine can own while a test keeps a handle on it, so the
    /// probe counter is still observable after the engine takes ownership.
    #[derive(Clone)]
    struct SharedVerifier(std::rc::Rc<SyntheticVerifier>);

    impl SharedVerifier {
        fn all(id: &str) -> Self {
            Self(std::rc::Rc::new(SyntheticVerifier::all(id)))
        }
        fn new(id: &str, confined: &[Capability]) -> Self {
            Self(std::rc::Rc::new(SyntheticVerifier::new(id, confined)))
        }
        fn probes(&self) -> usize {
            self.0.probes.get()
        }
        fn boxed(&self) -> Box<dyn EnforcementVerifier> {
            Box::new(self.clone())
        }
    }

    impl EnforcementVerifier for SharedVerifier {
        fn id(&self) -> VerifierId {
            self.0.id()
        }
        fn probe(&self, scope: &Scope, platform: Platform) -> BTreeSet<Capability> {
            self.0.probe(scope, platform)
        }
    }

    const MAX_LIFETIME_MS: u64 = 60_000;

    fn bootstrap_with(verifier: Box<dyn EnforcementVerifier>) -> EnforcementBootstrap {
        EnforcementBootstrap::new(
            verifier,
            Lifetime::from_millis(MAX_LIFETIME_MS).expect("a ceiling"),
        )
    }

    /// A bootstrapped engine on a deterministic clock, `scope()` declared, and
    /// the shared handle on the prober it owns.
    fn booted() -> (PolicyEngine, TestClock, SharedVerifier) {
        let clock = TestClock::new();
        let verifier = SharedVerifier::all(VERIFIER);
        let mut engine = PolicyEngine::with_enforcement(
            Platform::Darwin,
            [verifier_id()],
            Box::new(clock.clone()),
            bootstrap_with(verifier.boxed()),
        );
        assert!(engine.declare(scope(), grant()).accepted());
        (engine, clock, verifier)
    }

    /// An engine on a deterministic clock with `scope()` declared and **no**
    /// enforcement bootstrap: it has no enforceable path at all.
    fn clocked() -> (PolicyEngine, TestClock) {
        let clock = TestClock::new();
        let mut engine =
            PolicyEngine::with_clock(Platform::Darwin, [verifier_id()], Box::new(clock.clone()));
        assert!(engine.declare(scope(), grant()).accepted());
        (engine, clock)
    }

    fn read_action() -> Action {
        Action::Read {
            path: "/in/spec.md".into(),
        }
    }

    #[test]
    fn a_zero_lifetime_is_refused_and_no_default_is_invented() {
        assert_eq!(Lifetime::from_millis(0), Err(Denial::InvalidLifetime));
        assert_eq!(Lifetime::from_millis(1).map(|l| l.as_millis()), Ok(1));
    }

    #[test]
    fn an_engine_owned_probe_installs_enforceable_evidence() {
        let _verifier = SyntheticVerifier::all(VERIFIER);
        let (mut engine, _clock, verifier) = booted();
        let receipt = engine
            .probe_enforcement(&scope(), life())
            .expect("a declared scope with a confining probe is enforceable");
        assert_eq!(verifier.probes(), 1, "probed exactly once, by the engine");
        assert_eq!(receipt.scope(), &scope());
        assert_eq!(receipt.expires_at_ms(), LIFETIME_MS, "bounded from now");
        assert_eq!(
            engine.enforcement_mode(&scope()),
            Some(EnforcementMode::Enforceable)
        );
    }
    #[test]
    fn a_failed_probe_installs_nothing() {
        // A verifier that confines nothing is not evidence of anything.
        let verifier = SharedVerifier::new(VERIFIER, &[]);
        let clock = TestClock::new();
        let mut engine = PolicyEngine::with_enforcement(
            Platform::Darwin,
            [verifier_id()],
            Box::new(clock),
            bootstrap_with(verifier.boxed()),
        );
        assert!(engine.declare(scope(), grant()).accepted());
        assert_eq!(
            engine.probe_enforcement(&scope(), life()),
            Err(Denial::EnforcementUnverified)
        );
        assert_eq!(verifier.probes(), 1, "the engine did ask");
        assert_eq!(engine.enforcement_mode(&scope()), None);
        assert!(engine.strict(&scope()).is_none());
    }

    #[test]
    fn an_undeclared_scope_and_an_unbootstrapped_engine_are_refused() {
        // The scope must be declared before the engine will probe for it.
        let verifier = SharedVerifier::all(VERIFIER);
        let mut undeclared = PolicyEngine::with_enforcement(
            Platform::Darwin,
            [verifier_id()],
            Box::new(TestClock::new()),
            bootstrap_with(verifier.boxed()),
        );
        assert_eq!(
            undeclared.probe_enforcement(&scope(), life()),
            Err(Denial::UnknownScope)
        );
        assert_eq!(verifier.probes(), 0, "no probe for an unknown scope");

        // And an engine that was never bootstrapped has no enforceable path at
        // all: there is no parameter through which one could be supplied.
        let (mut unbooted, _clock) = clocked();
        assert_eq!(
            unbooted.probe_enforcement(&scope(), life()),
            Err(Denial::EnforcementNotBootstrapped)
        );
        assert_eq!(unbooted.enforcement_mode(&scope()), None);
        assert!(unbooted.strict(&scope()).is_none());
    }

    #[test]
    fn a_strict_caller_evaluates_and_spends_on_enforceable_evidence() {
        let (mut engine, _clock, _verifier) = booted();
        engine
            .probe_enforcement(&scope(), life())
            .expect("enforceable");
        let read = request(read_action(), None, 1);

        let mut strict = engine.strict(&scope()).expect("a strict caller");
        assert_eq!(strict.scope(), &scope());
        let permit = match strict.evaluate(&read) {
            Decision::Allow(permit) => permit,
            other => panic!("expected an allow, got {other:?}"),
        };
        assert_eq!(strict.consume(&permit), Ok(()));
        assert_eq!(strict.consume(&permit), Err(Denial::PermitAlreadyUsed));
    }

    #[test]
    fn a_strict_caller_refuses_a_request_for_another_scope() {
        let (mut engine, _clock, _verifier) = booted();
        engine
            .probe_enforcement(&scope(), life())
            .expect("enforceable");
        let foreign = Request {
            scope: Scope::new("1384", "coder", "r75guards2-1", "attempt-z"),
            action: read_action(),
            change: None,
            revision: 1,
        };
        let mut strict = engine.strict(&scope()).expect("a strict caller");
        assert_eq!(
            strict.evaluate(&foreign),
            Decision::Deny(Denial::UnknownScope),
            "a strict caller is bound to its own scope"
        );
    }
    #[test]
    fn evidence_expires_and_a_permit_issued_while_valid_is_then_refused() {
        let (mut engine, clock, _verifier) = booted();
        engine
            .probe_enforcement(&scope(), life())
            .expect("enforceable");
        let read = request(read_action(), None, 1);

        // Issued while the evidence is valid.
        let permit = match engine.strict(&scope()).expect("strict").evaluate(&read) {
            Decision::Allow(permit) => permit,
            other => panic!("expected an allow, got {other:?}"),
        };

        // Time moves past the lifetime. Nothing sleeps.
        clock.advance(LIFETIME_MS);
        assert_eq!(
            engine.enforcement_mode(&scope()),
            None,
            "expired evidence is not evidence"
        );
        // Checked at consume, not only at issue.
        assert_eq!(engine.consume(&permit), Err(Denial::EnforcementExpired));
        // And at evaluate.
        assert_eq!(
            engine.evaluate(&read),
            Decision::Deny(Denial::EnforcementExpired)
        );
        assert!(engine.strict(&scope()).is_none());
    }

    #[test]
    fn expiry_is_checked_at_install_too() {
        // A probe whose evidence is already stale by the time it would be
        // installed cannot be installed. Modelled by a verifier that advances
        // the clock past the lifetime while probing.
        let clock = TestClock::new();
        let verifier = AdvancingVerifier {
            inner: SharedVerifier::all(VERIFIER),
            clock: clock.clone(),
            by: LIFETIME_MS + 1,
        };
        let mut engine = PolicyEngine::with_enforcement(
            Platform::Darwin,
            [verifier_id()],
            Box::new(clock.clone()),
            bootstrap_with(Box::new(verifier)),
        );
        assert!(engine.declare(scope(), grant()).accepted());
        assert_eq!(
            engine.probe_enforcement(&scope(), life()),
            Err(Denial::EnforcementExpired)
        );
        assert_eq!(engine.enforcement_mode(&scope()), None);
    }

    /// A verifier that takes time: it advances the test clock while probing.
    struct AdvancingVerifier {
        inner: SharedVerifier,
        clock: TestClock,
        by: u64,
    }

    impl EnforcementVerifier for AdvancingVerifier {
        fn id(&self) -> VerifierId {
            self.inner.id()
        }
        fn probe(&self, scope: &Scope, platform: Platform) -> BTreeSet<Capability> {
            let seen = self.inner.probe(scope, platform);
            self.clock.advance(self.by);
            seen
        }
    }
    #[test]
    fn withdraw_and_redeclare_revoke_enforceable_evidence() {
        let (mut engine, _clock, verifier) = booted();
        engine
            .probe_enforcement(&scope(), life())
            .expect("enforceable");
        engine.withdraw(&scope());
        assert_eq!(engine.enforcement_mode(&scope()), None, "withdraw revokes");

        // Re-declaring the same grant does not bring the old evidence back:
        // the scope's generation moved, so a new probe is required.
        assert!(engine.declare(scope(), grant()).accepted());
        assert_eq!(
            engine.enforcement_mode(&scope()),
            None,
            "a change of declaration revokes the evidence with it"
        );
        engine
            .probe_enforcement(&scope(), life())
            .expect("a fresh probe re-arms it");
        assert_eq!(
            engine.enforcement_mode(&scope()),
            Some(EnforcementMode::Enforceable)
        );
        assert_eq!(verifier.probes(), 2, "one real probe per arming");
    }

    #[test]
    fn legacy_evidence_is_diagnostic_and_never_satisfies_a_strict_caller() {
        // The legacy path keeps working exactly as before — the same free
        // function, the same `accept_enforcement` — but what it installs is
        // diagnostic, so it is not authority for a strict caller.
        let verifier = SyntheticVerifier::all(VERIFIER);
        let mut engine = engine_ready();
        let read = request(read_action(), None, 1);
        assert!(
            matches!(engine.evaluate(&read), Decision::Allow(_)),
            "legacy behaviour is preserved"
        );
        assert_eq!(
            engine.enforcement_mode(&scope()),
            Some(EnforcementMode::Diagnostic)
        );
        assert!(
            engine.strict(&scope()).is_none(),
            "diagnostic evidence is not enforceable authority"
        );
        let _ = verifier;
    }

    #[test]
    fn enforceable_evidence_cannot_be_downgraded_by_a_legacy_install() {
        let (mut engine, _clock, verifier) = booted();
        engine
            .probe_enforcement(&scope(), life())
            .expect("enforceable");

        let legacy = verify_enforcement(&verifier, &scope(), Platform::Darwin).expect("a proof");
        assert_eq!(
            engine.accept_enforcement(legacy),
            Err(Denial::EnforcementDowngrade),
            "authority is never downgraded in place"
        );
        assert_eq!(
            engine.enforcement_mode(&scope()),
            Some(EnforcementMode::Enforceable),
            "the refusal left the real evidence intact"
        );
    }

    #[test]
    fn a_legacy_clone_cannot_become_enforceable_at_another_engine() {
        // The cross-engine first use: a proof minted against one engine's
        // verifier, never installed anywhere, carried to a fresh engine. The
        // legacy install still succeeds — that behaviour is preserved — but it
        // is diagnostic only, so it is not authority.
        let verifier = SyntheticVerifier::all(VERIFIER);
        let proof = verify_enforcement(&verifier, &scope(), Platform::Darwin).expect("a proof");
        let (mut b, _clock) = clocked();
        b.accept_enforcement(proof)
            .expect("legacy install is preserved");
        assert_eq!(verifier.probes(), 1, "B probed nothing itself");
        assert_eq!(
            b.enforcement_mode(&scope()),
            Some(EnforcementMode::Diagnostic)
        );
        assert!(
            b.strict(&scope()).is_none(),
            "relayed evidence is never enforceable authority"
        );
    }

    #[test]
    fn an_unrelated_scope_is_untouched_by_expiry_and_revocation() {
        let verifier = SharedVerifier::all(VERIFIER);
        let clock = TestClock::new();
        let mut engine = PolicyEngine::with_enforcement(
            Platform::Darwin,
            [verifier_id()],
            Box::new(clock.clone()),
            bootstrap_with(verifier.boxed()),
        );
        let neighbour = Scope::new("1384", "coder", "r75guards2-1", "attempt-b");
        assert!(engine.declare(scope(), grant()).accepted());
        assert!(engine.declare(neighbour.clone(), grant()).accepted());
        engine
            .probe_enforcement(&scope(), life())
            .expect("enforceable here");
        engine
            .probe_enforcement(&neighbour, Lifetime::from_millis(60_000).unwrap())
            .expect("enforceable there");

        clock.advance(LIFETIME_MS);
        engine.withdraw(&scope());
        assert_eq!(engine.enforcement_mode(&scope()), None);
        assert_eq!(
            engine.enforcement_mode(&neighbour),
            Some(EnforcementMode::Enforceable),
            "neither expiry nor withdrawal of one scope is a global halt"
        );
        assert!(engine.strict(&neighbour).is_some());
    }

    #[test]
    fn the_applicant_never_supplies_the_mint_time_or_the_proof() {
        // `probe_enforcement` takes a verifier, a scope and a lifetime — there
        // is no parameter through which an applicant could substitute a mint
        // time, and no enforceable proof is ever handed back to it. The receipt
        // is informational: it carries the scope, the expiry the engine chose
        // and the capabilities, and nothing installable.
        let (mut engine, clock, _verifier) = booted();
        clock.advance(1_000);
        let receipt = engine
            .probe_enforcement(&scope(), life())
            .expect("enforceable");
        assert_eq!(
            receipt.expires_at_ms(),
            1_000 + LIFETIME_MS,
            "the expiry is the engine's own clock plus the stated lifetime"
        );
        assert!(receipt.capabilities().contains(&Capability::FilesystemRead));
    }
    // -- W4b · identity is ownership, not a matching string ----------------
    //
    // Stage A of this change characterised the defect on the unchanged W4
    // code: an `Impostor` returning the trusted id obtained enforceable
    // authority, and a `ShapeShifter` passed the trust check with one id and
    // was stamped under another (both PASSED — see `logs5/120-w4b-defect.log`).
    // Neither object is expressible against this API any more: there is no
    // parameter through which a caller can offer a prober at all. What remains
    // testable is the pinning of the owned prober's identity.

    /// A prober the engine owns whose id changes after the first call.
    struct ShapeShifter {
        calls: std::cell::Cell<u32>,
    }

    impl EnforcementVerifier for ShapeShifter {
        fn id(&self) -> VerifierId {
            let n = self.calls.get();
            self.calls.set(n + 1);
            if n == 0 {
                verifier_id()
            } else {
                VerifierId("someone-else".into())
            }
        }
        fn probe(&self, _scope: &Scope, _platform: Platform) -> BTreeSet<Capability> {
            [Capability::FilesystemRead].into_iter().collect()
        }
    }

    #[test]
    fn an_owned_prober_that_changes_its_id_installs_nothing() {
        // The bootstrap pins the id it saw at construction; a prober that
        // answers differently later is refused, and nothing is installed.
        let clock = TestClock::new();
        let mut engine = PolicyEngine::with_enforcement(
            Platform::Darwin,
            [verifier_id()],
            Box::new(clock),
            bootstrap_with(Box::new(ShapeShifter {
                calls: std::cell::Cell::new(0),
            })),
        );
        assert!(engine.declare(scope(), grant()).accepted());
        assert_eq!(
            engine.probe_enforcement(&scope(), life()),
            Err(Denial::EnforcementUnverified)
        );
        assert_eq!(engine.enforcement_mode(&scope()), None);
        assert!(engine.strict(&scope()).is_none());
    }

    #[test]
    fn the_bootstrap_pins_an_origin_and_a_lifetime_ceiling() {
        let first = bootstrap_with(SharedVerifier::all(VERIFIER).boxed());
        let second = bootstrap_with(SharedVerifier::all(VERIFIER).boxed());
        assert_ne!(
            first.origin(),
            second.origin(),
            "an origin is the engine's own, not the id the verifier claims"
        );
        assert_eq!(first.max_lifetime().as_millis(), MAX_LIFETIME_MS);
    }

    #[test]
    fn a_requested_lifetime_can_never_exceed_the_bootstrap_ceiling() {
        let (mut engine, _clock, _verifier) = booted();
        let receipt = engine
            .probe_enforcement(
                &scope(),
                Lifetime::from_millis(MAX_LIFETIME_MS * 10).unwrap(),
            )
            .expect("enforceable");
        assert_eq!(
            receipt.expires_at_ms(),
            MAX_LIFETIME_MS,
            "narrowed to the ceiling fixed at bootstrap"
        );
        let shorter = engine
            .probe_enforcement(&scope(), Lifetime::from_millis(1_000).unwrap())
            .expect("enforceable");
        assert_eq!(
            shorter.expires_at_ms(),
            1_000,
            "a lifetime under the ceiling is honoured as asked"
        );
    }
    #[test]
    fn a_failed_fresh_probe_invalidates_the_earlier_proof_and_its_permits() {
        // Renewal is not optional good news: if the boundary no longer holds,
        // the evidence that said it did must go, and nothing issued under it
        // may revive.
        let clock = TestClock::new();
        let verifier = SharedVerifier::all(VERIFIER);
        let mut engine = PolicyEngine::with_enforcement(
            Platform::Darwin,
            [verifier_id()],
            Box::new(clock),
            bootstrap_with(Box::new(FadingVerifier {
                inner: verifier.clone(),
                fail_after: 1,
            })),
        );
        assert!(engine.declare(scope(), grant()).accepted());
        engine
            .probe_enforcement(&scope(), life())
            .expect("the first probe confines something");
        let read = request(read_action(), None, 1);
        let permit = match engine.strict(&scope()).expect("strict").evaluate(&read) {
            Decision::Allow(permit) => permit,
            other => panic!("expected an allow, got {other:?}"),
        };

        // The second probe finds nothing confined.
        assert_eq!(
            engine.probe_enforcement(&scope(), life()),
            Err(Denial::EnforcementUnverified)
        );
        assert_eq!(
            engine.enforcement_mode(&scope()),
            None,
            "a failed renewal retires the evidence it could not renew"
        );
        assert!(engine.strict(&scope()).is_none());
        assert!(
            engine.consume(&permit).is_err(),
            "no permit survives the authority it was issued under"
        );
    }

    /// A prober that stops confining anything after `fail_after` probes.
    struct FadingVerifier {
        inner: SharedVerifier,
        fail_after: usize,
    }

    impl EnforcementVerifier for FadingVerifier {
        fn id(&self) -> VerifierId {
            self.inner.id()
        }
        fn probe(&self, scope: &Scope, platform: Platform) -> BTreeSet<Capability> {
            let seen = self.inner.probe(scope, platform);
            if self.inner.probes() > self.fail_after {
                return BTreeSet::new();
            }
            seen
        }
    }

    #[test]
    fn a_clock_that_rolls_back_cannot_resurrect_expired_evidence() {
        let (mut engine, clock, _verifier) = booted();
        engine
            .probe_enforcement(&scope(), life())
            .expect("enforceable");
        let read = request(read_action(), None, 1);
        let permit = match engine.strict(&scope()).expect("strict").evaluate(&read) {
            Decision::Allow(permit) => permit,
            other => panic!("expected an allow, got {other:?}"),
        };

        clock.advance(LIFETIME_MS);
        assert_eq!(engine.enforcement_mode(&scope()), None, "expired");

        // Time goes backwards. Expiry is not undone by it.
        clock.rewind(LIFETIME_MS);
        assert_eq!(
            engine.enforcement_mode(&scope()),
            None,
            "a rolled-back clock must not revive expired evidence"
        );
        assert_eq!(engine.consume(&permit), Err(Denial::EnforcementExpired));
        assert!(engine.strict(&scope()).is_none());
    }
    // -- W4c · the trusted allow-set is checked on every enforceable path ----

    /// A bootstrapped engine whose prober claims `id`, with `trusted` as the
    /// engine's allow-set. The two are deliberately independent here.
    fn booted_as(id: &str, trusted: Vec<VerifierId>) -> (PolicyEngine, TestClock, SharedVerifier) {
        let clock = TestClock::new();
        let verifier = SharedVerifier::all(id);
        let mut engine = PolicyEngine::with_enforcement(
            Platform::Darwin,
            trusted,
            Box::new(clock.clone()),
            bootstrap_with(verifier.boxed()),
        );
        assert!(engine.declare(scope(), grant()).accepted());
        (engine, clock, verifier)
    }

    #[test]
    fn a_trusted_bootstrap_prober_mints_authority_a_strict_caller_can_use() {
        // The positive half: trust and pinning both hold, so the strict path —
        // not plain `evaluate` — issues and spends a permit.
        let (mut engine, _clock, verifier) = booted_as(VERIFIER, vec![verifier_id()]);
        engine
            .probe_enforcement(&scope(), life())
            .expect("a trusted, pinned prober is enforceable");
        assert_eq!(verifier.probes(), 1, "probed exactly once");
        assert_eq!(
            engine.enforcement_mode(&scope()),
            Some(EnforcementMode::Enforceable)
        );
        let read = request(read_action(), None, 1);
        let mut strict = engine.strict(&scope()).expect("a strict caller");
        let permit = match strict.evaluate(&read) {
            Decision::Allow(permit) => permit,
            other => panic!("expected an allow, got {other:?}"),
        };
        assert_eq!(strict.consume(&permit), Ok(()));
    }

    #[test]
    fn a_rogue_bootstrap_prober_is_never_consulted_and_arms_nothing() {
        // QA's finding (qa3-strict.rs): owning the prober is not the same as
        // being told to trust it. An engine trusting one id must refuse a
        // bootstrap prober claiming another, without asking it anything.
        let (mut engine, _clock, rogue) = booted_as("not-trusted", vec![verifier_id()]);
        assert_eq!(
            engine.probe_enforcement(&scope(), life()),
            Err(Denial::EnforcementUnverified),
            "a prober outside the trusted set must not mint enforceable evidence"
        );
        assert_eq!(rogue.probes(), 0, "and must not even be asked");
        assert_eq!(
            engine.enforcement_mode(&scope()),
            None,
            "no receipt, no evidence"
        );
        assert!(
            engine.strict(&scope()).is_none(),
            "so no strict caller exists for the scope"
        );
        assert!(matches!(
            engine.evaluate(&request(read_action(), None, 1)),
            Decision::Deny(_)
        ));
    }

    #[test]
    fn an_empty_trusted_list_trusts_nobody_and_has_no_fallback() {
        let (mut engine, _clock, verifier) = booted_as(VERIFIER, vec![]);
        assert_eq!(
            engine.probe_enforcement(&scope(), life()),
            Err(Denial::EnforcementUnverified)
        );
        assert_eq!(verifier.probes(), 0);
        // Repeating it does not eventually succeed: there is no revival path.
        assert_eq!(
            engine.probe_enforcement(&scope(), life()),
            Err(Denial::EnforcementUnverified)
        );
        assert_eq!(verifier.probes(), 0);
        assert!(engine.strict(&scope()).is_none());
    }
    #[test]
    fn a_failed_probe_leaves_legacy_diagnostic_evidence_as_it_was() {
        // Pol2.md's finding, characterised rather than quietly changed: with
        // legacy diagnostic evidence present, a probe that finds nothing
        // confined refuses *this* call and retires nothing, because `retire`
        // acts on enforceable evidence only. The legacy path is unchanged — and
        // that is exactly what the compatibility rationale promises — while the
        // strict path is still refused, which is where the guarantee lives.
        let clock = TestClock::new();
        let fading = SharedVerifier::new(VERIFIER, &[]);
        let mut engine = PolicyEngine::with_enforcement(
            Platform::Darwin,
            [verifier_id()],
            Box::new(clock),
            bootstrap_with(fading.boxed()),
        );
        assert!(engine.declare(scope(), grant()).accepted());

        // Legacy, caller-supplied evidence: diagnostic by construction.
        let legacy_prober = SyntheticVerifier::all(VERIFIER);
        let legacy =
            verify_enforcement(&legacy_prober, &scope(), Platform::Darwin).expect("a legacy proof");
        engine.accept_enforcement(legacy).expect("legacy install");
        assert_eq!(
            engine.enforcement_mode(&scope()),
            Some(EnforcementMode::Diagnostic)
        );
        let read = request(read_action(), None, 1);
        let before = match engine.evaluate(&read) {
            Decision::Allow(permit) => permit,
            other => panic!("legacy evidence issues permits by design, got {other:?}"),
        };

        // The probe comes back empty.
        assert_eq!(
            engine.probe_enforcement(&scope(), life()),
            Err(Denial::EnforcementUnverified)
        );
        assert_eq!(fading.probes(), 1, "the engine did ask");

        // Characterisation, stated as it is: the diagnostic evidence is still
        // there and the permit issued under it still spends.
        assert_eq!(
            engine.enforcement_mode(&scope()),
            Some(EnforcementMode::Diagnostic),
            "a failed probe does not retire legacy evidence"
        );
        assert_eq!(engine.consume(&before), Ok(()));
        assert!(matches!(engine.evaluate(&read), Decision::Allow(_)));

        // And the guarantee that does hold: no strict caller, ever, on it.
        assert!(
            engine.strict(&scope()).is_none(),
            "diagnostic evidence is never enforceable authority"
        );
    }
}
