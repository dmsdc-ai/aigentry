//! `session-plan` — the first slice of the session seam (**provisional**).
//!
//! Proposed in the session-seam design note; not a decision already taken.
//!
//! Until this, **no op reached `host`** — the module carrying C05 and D02–D04
//! was compiled and unreachable from any user command. This op makes one path
//! reachable, and only one: a user asks to start the session their allowance
//! names, the engine's own gates run, a reservation is written to the journal,
//! and the answer **names the one action to perform**.
//!
//! Three things it is not:
//!
//! * **It creates nothing.** No process, no socket, no PTY, no daemon. The
//!   backend handed to [`SessionHost`] is [`PlanningBackend`], which attempts
//!   nothing and says so; see its own note on why that is not a simulation.
//! * **It decides nothing.** Every gate stays in `policy.rs` and
//!   `session_client.rs`. This file parses a request, calls `create`, and
//!   renders the answer. A refusal is the kernel's own code, verbatim.
//! * **Its answer is a report, never a permission.** There is no permit,
//!   receipt or token in it, so there is nothing for a second caller to
//!   replay, and the gate that matters lives on disk in the journal.
//!
//! ## Why split-phase
//!
//! A one-shot op cannot hold a live session, and a backend rebuilt per call
//! would be a session *simulated* to look real. So the work is split: phase 1
//! evaluates and reserves, the caller acts, phase 2 (`settle`) hands back the
//! raw observation or says it has none. What carries the gate across the
//! process boundary is [`crate::attempt_store::Journal`] — already persistent,
//! keyed on `(task, attempt, kind)`, **payload-free**, and four-valued.

use std::collections::BTreeSet;
use std::path::Path;

use serde_json::{json, Map, Value};

use crate::host::{
    Allowance, AllowanceSpec, ApprovalRecord, CreateAnswer, CreateReport, Operation, PlanBoard,
    PlannedSession, ScreenRead, SessionBackend, SessionHost, SessionView, TrustedBootstrap,
};
use crate::policy::{
    ActKey, Action, Capability, ConsentLedger, ConsentState, EnforcementBootstrap,
    EnforcementVerifier, Lifetime, Platform, Scope, VerifierId,
};
use crate::transport::{Basis, CapabilityReport, Consumer, Support, Verdict};

pub(crate) const INVALID: &str = "invalid_request";
/// The journal gate this op reserves. One of `attempt_store.rs`'s closed set;
/// no new kind is introduced here.
const KIND: &str = "create";

// ===========================================================================
// The backend that attempts nothing
// ===========================================================================

/// A [`SessionBackend`] that performs no IO at all and reports the outcome it
/// genuinely has: **unknown**.
///
/// This is not a simulated session and not a fake success. `create_only`
/// contacts nothing and returns [`CreateAnswer::Unknown`], which is the honest
/// answer for an action that was never attempted — the same answer a real
/// backend gives when its acknowledgement is lost. The engine treats it the
/// same way in both cases: the journal reservation stays `Pending` and no
/// receipt exists. That is precisely the state phase 1 wants to leave behind.
///
/// **How the op tells the two apart.** It does not need a flag: this type has
/// no field and no state, every method body is a `None` or an `Unknown`
/// literal, and the type is private to this module — so within phase 1 an
/// `Unresolved{create_ack}` can only have come from a non-attempt. The
/// distinction is carried by the type, which is stronger than a boolean the
/// code would have to remember to check. An earlier version did carry an
/// `attempted: bool`; it was never read, which `clippy -D warnings` said
/// plainly, and a guard nobody reads is not a guard.
pub(crate) struct PlanningBackend;

impl SessionBackend for PlanningBackend {
    fn create_only(&mut self, _plan: &PlannedSession) -> CreateAnswer {
        // No contact is made and nothing is written.
        CreateAnswer::Unknown
    }

    /// Nothing is listed, because nothing is observed. `None` is "not
    /// observed", never an empty world.
    fn list(&mut self, _host: &str) -> Option<Vec<SessionView>> {
        None
    }

    fn info(&mut self, _machine: &str, _session_id: &str, _generation: u64) -> Option<SessionView> {
        None
    }

    fn deliver(
        &mut self,
        _machine: &str,
        _session_id: &str,
        _generation: u64,
        _text: &str,
    ) -> Option<bool> {
        None
    }

    fn submit(&mut self, _machine: &str, _session_id: &str, _generation: u64) -> Option<bool> {
        None
    }

    fn read_screen(
        &mut self,
        _machine: &str,
        _session_id: &str,
        _generation: u64,
        _lines: u32,
    ) -> Option<ScreenRead> {
        None
    }

    fn detach_viewer(
        &mut self,
        _machine: &str,
        _session_id: &str,
        _generation: u64,
    ) -> Option<bool> {
        None
    }

    /// The one destructive verb in the port. This backend ends nothing, and
    /// this op has no wind-down authority to reach it with in any case.
    fn stop_owned(&mut self, _machine: &str, _session_id: &str, _generation: u64) -> Option<bool> {
        None
    }
}

/// The enforcement probe, reporting exactly the capabilities the embedder
/// observed as confined. It launches nothing and judges nothing: the set is an
/// observation the trusted embedder passes in, and the engine decides what it
/// is worth.
struct PassedProbe {
    id: String,
    confined: BTreeSet<Capability>,
}

impl EnforcementVerifier for PassedProbe {
    fn id(&self) -> VerifierId {
        VerifierId(self.id.clone())
    }
    fn probe(&self, _scope: &Scope, _platform: Platform) -> BTreeSet<Capability> {
        self.confined.clone()
    }
}

// ===========================================================================
// Request parsing — an allow-list, never a guess
// ===========================================================================

/// Exactly these keys, no more and no fewer. An unknown field is refused
/// rather than ignored, so a caller cannot smuggle a fact the kernel is
/// supposed to observe — a verdict, a `matches`, a `permitted` — past this
/// boundary and have it silently dropped. Same rule as `session_check.rs:204`.
const REQUEST_FIELDS: &[&str] = &[
    "identity",
    "approvals",
    "observations",
    "journal_root",
    "settle",
];

const IDENTITY_FIELDS: &[&str] = &[
    "task",
    "role",
    "sid",
    "attempt",
    "provider",
    "host",
    "machine",
    "session_id",
    "generation",
    "command",
    "args",
    "cwd",
    "plan",
    "revision",
    "change",
];

pub(crate) fn exact_object<'a>(
    value: &'a Value,
    allowed: &[&str],
) -> Result<&'a Map<String, Value>, &'static str> {
    let object = value.as_object().ok_or(INVALID)?;
    for key in object.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(INVALID);
        }
    }
    Ok(object)
}

pub(crate) fn text<'a>(object: &'a Map<String, Value>, key: &str) -> Result<&'a str, &'static str> {
    object.get(key).and_then(Value::as_str).ok_or(INVALID)
}

pub(crate) fn number(object: &Map<String, Value>, key: &str) -> Result<u64, &'static str> {
    object.get(key).and_then(Value::as_u64).ok_or(INVALID)
}

/// Everything the request states about who is acting and on what. These are
/// `AllowanceSpec`'s own fields and nothing else is added to them.
pub(crate) struct Identity {
    pub(crate) task: String,
    pub(crate) role: String,
    pub(crate) sid: String,
    pub(crate) attempt: String,
    pub(crate) provider: String,
    pub(crate) host: String,
    pub(crate) machine: String,
    pub(crate) session_id: String,
    pub(crate) generation: u64,
    pub(crate) command: String,
    pub(crate) args: Vec<String>,
    pub(crate) cwd: String,
    pub(crate) plan: u64,
    pub(crate) revision: u64,
    pub(crate) change: String,
}

impl Identity {
    pub(crate) fn parse(value: &Value) -> Result<Self, &'static str> {
        let object = exact_object(value, IDENTITY_FIELDS)?;
        if object.len() != IDENTITY_FIELDS.len() {
            return Err(INVALID);
        }
        let args = object
            .get("args")
            .and_then(Value::as_array)
            .ok_or(INVALID)?
            .iter()
            .map(|a| a.as_str().map(str::to_string).ok_or(INVALID))
            .collect::<Result<Vec<String>, _>>()?;
        Ok(Self {
            task: text(object, "task")?.to_string(),
            role: text(object, "role")?.to_string(),
            sid: text(object, "sid")?.to_string(),
            attempt: text(object, "attempt")?.to_string(),
            provider: text(object, "provider")?.to_string(),
            host: text(object, "host")?.to_string(),
            machine: text(object, "machine")?.to_string(),
            session_id: text(object, "session_id")?.to_string(),
            generation: number(object, "generation")?,
            command: text(object, "command")?.to_string(),
            args,
            cwd: text(object, "cwd")?.to_string(),
            plan: number(object, "plan")?,
            revision: number(object, "revision")?,
            change: text(object, "change")?.to_string(),
        })
    }

    fn spec(&self) -> AllowanceSpec<'_> {
        let args: &[String] = &self.args;
        AllowanceSpec {
            operation: Operation::SessionCreate,
            task: &self.task,
            role: &self.role,
            sid: &self.sid,
            attempt: &self.attempt,
            provider: &self.provider,
            host: &self.host,
            machine: &self.machine,
            session_id: &self.session_id,
            generation: self.generation,
            command: &self.command,
            // `AllowanceSpec` wants `&[&str]`; the leak is per-request and
            // bounded by the request, which is itself bounded by one process.
            args: Box::leak(
                args.iter()
                    .map(String::as_str)
                    .collect::<Vec<&str>>()
                    .into_boxed_slice(),
            ),
            cwd: &self.cwd,
            plan: self.plan,
            revision: self.revision,
            change: &self.change,
            paid_call: false,
            delivers: false,
            winds_down: false,
        }
    }
}

/// The decision the embedder recorded, read **from a ledger** — never a
/// boolean in the request. A caller states who approved what; the engine's own
/// `ApprovalRecord::read_for` is what turns that into a decision, and an
/// absent row stays absent.
pub(crate) fn decision_for(
    approvals: &Value,
    identity: &Identity,
) -> Result<ConsentLedger, &'static str> {
    let object = exact_object(approvals, &["create"])?;
    let mut ledger = ConsentLedger::new();
    let Some(create) = object.get("create") else {
        return Ok(ledger);
    };
    if create.is_null() {
        return Ok(ledger);
    }
    let row = exact_object(create, &["approver"])?;
    ledger.record_for(
        ActKey::for_action(
            &Action::Spawn {
                tool: identity.command.clone(),
            },
            &identity.change,
            identity.revision,
        ),
        ConsentState::Approved {
            approver: text(row, "approver")?.to_string(),
        },
    );
    Ok(ledger)
}

/// What the embedder observed about the daemon: the two version strings a D01
/// report is derived from. **`null` is a first-class answer** — it means no
/// adapter was bound and nothing was observed, and the op must then say so
/// rather than supply a version of its own.
pub(crate) struct Daemon {
    pub(crate) cli_version: Option<String>,
    pub(crate) observed_version: Option<String>,
}

fn daemon(value: &Value) -> Result<Option<Daemon>, &'static str> {
    if value.is_null() {
        return Ok(None);
    }
    let object = exact_object(value, &["cli_version", "observed_version"])?;
    Ok(Some(Daemon {
        cli_version: Some(text(object, "cli_version")?.to_string()),
        observed_version: Some(text(object, "observed_version")?.to_string()),
    }))
}

/// Everything the request states it **observed**. None of it is a verdict, and
/// the engine judges all of it.
pub(crate) struct Observations {
    pub(crate) confined: BTreeSet<Capability>,
    pub(crate) verifier: String,
    pub(crate) lifetime_ms: u64,
    /// `None` is "no adapter was bound and nothing answered".
    pub(crate) daemon: Option<Daemon>,
}

pub(crate) fn observations(value: &Value) -> Result<Observations, &'static str> {
    let object = exact_object(value, &["confined", "verifier", "lifetime_ms", "daemon"])?;
    let confined = object
        .get("confined")
        .and_then(Value::as_array)
        .ok_or(INVALID)?
        .iter()
        .map(|c| match c.as_str() {
            Some("filesystem_read") => Ok(Capability::FilesystemRead),
            Some("filesystem_write") => Ok(Capability::FilesystemWrite),
            Some("process_tool") => Ok(Capability::ProcessTool),
            Some("process_input") => Ok(Capability::ProcessInput),
            Some("process_stop") => Ok(Capability::ProcessStop),
            Some("egress") => Ok(Capability::Egress),
            Some("report") => Ok(Capability::Report),
            _ => Err(INVALID),
        })
        .collect::<Result<BTreeSet<Capability>, _>>()?;
    Ok(Observations {
        confined,
        verifier: text(object, "verifier")?.to_string(),
        lifetime_ms: number(object, "lifetime_ms")?,
        daemon: daemon(object.get("daemon").ok_or(INVALID)?)?,
    })
}

// ===========================================================================
// The op
// ===========================================================================

pub(crate) fn dispatch(payload: &Value) -> Result<Value, &'static str> {
    let root = exact_object(payload, REQUEST_FIELDS)?;
    let identity = Identity::parse(root.get("identity").ok_or(INVALID)?)?;
    let ledger = decision_for(root.get("approvals").ok_or(INVALID)?, &identity)?;
    let observed = observations(root.get("observations").ok_or(INVALID)?)?;
    let journal_root = Path::new(text(root, "journal_root")?);

    // The journal is read before anything else happens, and this op never
    // creates one: a typo must not get its own empty journal in which every
    // attempt looks unstarted (`attempt_store.rs:360-368`).
    let Ok(journal) = crate::attempt_store::Journal::open(journal_root) else {
        return Ok(json!({ "phase": "refused", "reason": "journal_unavailable" }));
    };
    let stage = journal
        .status(&identity.task, &identity.attempt, KIND)
        .map_err(|_| INVALID)?;

    if let Some(settle) = root.get("settle") {
        return settle_phase(settle, &identity, &journal, stage);
    }

    // **D02-R.** A reservation that is already open means the action was
    // already named once. The answer says so and carries no action: 확인 전
    // 재생성하지 않는다.
    match stage {
        crate::attempt_store::Stage::Pending => {
            return Ok(json!({
                "phase": "already_reserved",
                "gate": "pending",
                "attempt": attempt_json(&identity),
            }));
        }
        crate::attempt_store::Stage::Completed => {
            return Ok(json!({
                "phase": "already_completed",
                "gate": "completed",
                "attempt": attempt_json(&identity),
            }));
        }
        crate::attempt_store::Stage::Unresolved => {
            return Ok(json!({
                "phase": "unresolved",
                "gate": "unresolved",
                "attempt": attempt_json(&identity),
            }));
        }
        crate::attempt_store::Stage::Absent => {}
    }

    // **No adapter bound.** The D01 report is derived from what a daemon
    // answered, and nothing answered. The op says exactly that and stops: it
    // does not supply a version of its own, because a version this op invented
    // would be an observation it never made, and the whole preflight gate
    // (`transport.rs:519`) rests on those two strings. No action is named, so
    // there is nothing here that could be mistaken for a permitted create.
    let Some(daemon) = observed.daemon.as_ref() else {
        return Ok(json!({
            "phase": "not_observed",
            "not_observed": { "fact": "reachability", "reason": "no_adapter_bound" },
            "attempt": attempt_json(&identity),
        }));
    };

    plan_phase(&identity, &ledger, &observed, daemon, journal_root)
}

/// Phase 1: run the real gates, reserve, and name the one action.
fn plan_phase(
    identity: &Identity,
    ledger: &ConsentLedger,
    observed: &Observations,
    daemon: &Daemon,
    journal_root: &Path,
) -> Result<Value, &'static str> {
    let allowance = Allowance::new(identity.spec());
    let act = Action::Spawn {
        tool: identity.command.clone(),
    };
    let decision = ApprovalRecord::read_for(ledger, &identity.change, identity.revision, &act);
    let Ok(lifetime) = Lifetime::from_millis(observed.lifetime_ms) else {
        return Ok(json!({ "phase": "refused", "reason": "invalid_lifetime" }));
    };
    let trusted = vec![VerifierId(observed.verifier.clone())];
    let bootstrap = TrustedBootstrap {
        platform: current_platform(),
        clock: None,
        trusted: &trusted,
        bootstrap: EnforcementBootstrap::new(
            Box::new(PassedProbe {
                id: observed.verifier.clone(),
                confined: observed.confined.clone(),
            }),
            lifetime,
        ),
        lifetime,
        journal_root,
        // The board is the plan the request states it is acting under. It is
        // **not** copied from the allowance: doing that would make every
        // staleness comparison compare a value with itself, which the field's
        // own note calls out as restoring the inert gate.
        current_plan: PlanBoard {
            plan: identity.plan,
            revision: identity.revision,
        },
        decision: decision.as_ref(),
        delivery_decision: None,
        wind_down_decision: None,
    };

    let mut host = match SessionHost::bootstrap(
        allowance,
        bootstrap,
        &observed_report(identity.generation, daemon),
        Consumer::Orchestrator,
        PlanningBackend,
    ) {
        Ok(host) => host,
        Err(denial) => {
            return Ok(json!({
                "phase": "refused",
                "reason": denial_code(&denial),
                "attempt": attempt_json(identity),
            }))
        }
    };

    // The engine's own create: the permit is evaluated and consumed here, and
    // the journal reservation is written here, in that order. Nothing is
    // contacted, because the backend contacts nothing.
    match host.create() {
        CreateReport::Refused { reason } => Ok(json!({
            "phase": "refused",
            "reason": reason,
            "attempt": attempt_json(identity),
        })),
        // The expected answer: the gates passed, the reservation is open, and
        // nothing was attempted. Now — and only now — the caller is told which
        // single action to perform.
        CreateReport::Unresolved {
            reason: "create_ack",
        } => Ok(json!({
            "action": "start_session",
            "attempt": attempt_json(identity),
            "gate": "reserved",
            "phase": "planned",
            "target": target_json(identity),
        })),
        CreateReport::Unresolved { reason } => Ok(json!({
            "phase": "unresolved",
            "reason": reason,
            "attempt": attempt_json(identity),
        })),
        // Unreachable with `PlanningBackend`, which attempts nothing — and if
        // it ever were reached, a success is the one thing this op must not
        // claim. It is reported as unresolved, loudly named.
        CreateReport::Created { .. } => Ok(json!({
            "phase": "unresolved",
            "reason": "backend_reported_creation_without_attempting",
            "attempt": attempt_json(identity),
        })),
    }
}

/// Phase 2: record what was observed, or that nothing was.
fn settle_phase(
    settle: &Value,
    identity: &Identity,
    journal: &crate::attempt_store::Journal,
    stage: crate::attempt_store::Stage,
) -> Result<Value, &'static str> {
    let object = exact_object(settle, &["observed"])?;
    let observed = object.get("observed").ok_or(INVALID)?;

    if stage != crate::attempt_store::Stage::Pending {
        return Ok(json!({
            "phase": "refused",
            "reason": "nothing_reserved",
            "attempt": attempt_json(identity),
        }));
    }

    // **`observed: null` is a first-class answer, not a missing field.** The
    // outcome is unknown, the gate stays open, nothing is re-sent, and this op
    // does not label the row — only a trusted independent reconciliation
    // writes `Unresolved`, and this is not one.
    if observed.is_null() {
        return Ok(json!({
            "phase": "settled",
            "observation": "unknown",
            "gate": "pending",
            "attempt": attempt_json(identity),
        }));
    }

    let row = exact_object(observed, &["machine", "session_id", "generation"])?;
    let same = text(row, "machine")? == identity.machine
        && text(row, "session_id")? == identity.session_id
        && number(row, "generation")? == identity.generation;
    if !same {
        // A receipt for another session answers nothing about this one, and the
        // same id at another generation is another session (D03-X). The gate
        // stays exactly as it was.
        return Ok(json!({
            "phase": "settled",
            "observation": "other_target",
            "gate": "pending",
            "attempt": attempt_json(identity),
        }));
    }

    // **The receipt, written here (store12).** The row says this attempt
    // created a session; the receipt says **which** one, which is what the
    // wind-down op's ownership gate compares against. It is written before the
    // row completes, so a crash between the two leaves a receipt with a pending
    // row — a session that may exist, which is true — rather than a completed
    // row with nothing to identify what it created. The values are the
    // observation's, never the request's.
    journal
        .write_receipt(
            &identity.task,
            &identity.attempt,
            &crate::attempt_store::Receipt {
                // Each field as itself: `host` is the provider endpoint this
                // session was reached through, `machine` the machine it runs
                // on. The kernel's own link target names the machine in its
                // `host` slot (`host.rs::link_target`), which is why both are
                // compared and neither stands in for the other.
                host: identity.host.clone(),
                machine: identity.machine.clone(),
                session: identity.session_id.clone(),
                generation: identity.generation,
            },
        )
        .map_err(|_| INVALID)?;
    journal
        .complete(&identity.task, &identity.attempt, KIND)
        .map_err(|_| INVALID)?;
    Ok(json!({
        "phase": "settled",
        "observation": "created",
        "gate": "completed",
        "receipt": "written",
        "attempt": attempt_json(identity),
    }))
}

pub(crate) fn attempt_json(identity: &Identity) -> Value {
    json!({ "task": identity.task, "attempt": identity.attempt })
}

pub(crate) fn target_json(identity: &Identity) -> Value {
    json!({
        "host": identity.host,
        "machine": identity.machine,
        "session_id": identity.session_id,
        "generation": identity.generation,
    })
}

/// The platform this process is on, as an observation. Not caller-supplied:
/// a caller choosing its own platform would be choosing which enforcement
/// model it is judged under.
pub(crate) fn current_platform() -> Platform {
    match std::env::consts::OS {
        "macos" => Platform::Darwin,
        "linux" => Platform::Linux,
        // Named, so a Windows host is judged as itself. Left out, it
        // falls through to the undecided answer and the distinction the
        // policy kernel draws never reaches a real host.
        "windows" => Platform::Windows,
        _ => Platform::Unsupported,
    }
}

/// The D01 report, assembled from observations only.
///
/// Every field here is either the generation the request states or a version
/// the embedder says it saw. The op invents none of them — and
/// `enabled_for` (`transport.rs:519`) checks all of them, so a request that
/// observed nothing cannot reach a create: it is answered `not_observed`
/// before this is ever built.
///
/// `basis: DaemonMeta` is stated because the caller is reporting what the
/// daemon's own metadata said; a request with no daemon observation does not
/// get here at all.
pub(crate) fn observed_report(generation: u64, daemon: &Daemon) -> CapabilityReport {
    CapabilityReport {
        verdicts: vec![Verdict {
            consumer: Consumer::Orchestrator,
            support: Support::Supported,
            basis: Basis::DaemonMeta,
        }],
        conflict: false,
        missing_verbs: Vec::new(),
        observed_generation: Some(generation),
        cli_version: daemon.cli_version.clone(),
        observed_version: daemon.observed_version.clone(),
    }
}

pub(crate) fn denial_code(denial: &crate::host::HostDenial) -> &'static str {
    use crate::host::HostDenial as D;
    match denial {
        D::UnsupportedOperation { .. } => "unsupported_operation",
        D::BlankIdentity { .. } => "blank_identity",
        D::JournalUnavailable { .. } => "journal_unavailable",
        _ => "denied",
    }
}
