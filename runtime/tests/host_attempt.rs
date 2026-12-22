//! W5 · The embedder entry, exercised from **outside** the crate (C05 · D02).
//!
//! Everything here goes through `aigentry_runtime::host`'s public surface only.
//! That is the point of the file: a caller that cannot reach `provider` or
//! `session_client` must still be able to run a real dispatch and a real
//! creation, and must be refused by the real gates rather than by anything this
//! test does itself. The counters asserted on are the synthetic backends' own —
//! what was actually asked of the outside world, not what the handle intended.
//!
//! Nothing in here starts a process, opens a socket or touches a live session:
//! the backends are in-memory, the journal roots are fresh directories, and the
//! session port has no delivery or stop verb to call.

#![cfg(unix)]

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use aigentry_runtime::host::{
    Allowance, AllowanceSpec, ApprovalRecord, CreateAnswer, CreateReport, DispatchReport,
    HostDenial, IoReport, Operation, PlanBoard, PlannedSession, ProviderBackend, ProviderFrame,
    ProviderHost, ScreenRead, SessionBackend, SessionHost, SessionView, TrustedBootstrap,
    MAX_SCREEN_LINES,
};
use aigentry_runtime::policy::{
    ActKey, Action, Capability, ConsentKey, ConsentLedger, ConsentState, EnforcementBootstrap,
    EnforcementVerifier, Lifetime, MonotonicClock, Platform, Scope, SessionRef, VerifierId,
    WindDown, WindDownVerb, DELIVER_TARGET_PREFIX,
};
use aigentry_runtime::transport::{Basis, CapabilityReport, Consumer, Support, Verdict};

const TASK: &str = "1384";
const ROLE: &str = "coder";
const SID: &str = "r75link-1";
const ATTEMPT: &str = "a-1";
const PROVIDER: &str = "synthetic-provider";
const HOST: &str = "provider.invalid";
const OTHER_HOST: &str = "second.invalid";
const MACHINE: &str = "local";
const SESSION: &str = "syn-1";
const GENERATION: u64 = 7;
const COMMAND: &str = "/bin/sh";
const CWD: &str = "/work/attempt-a-1";
const CHANGE: &str = "ch-1";
const APPROVER: &str = "operator";
const VERIFIER: &str = "deny-probe";
const PLAN: u64 = 4;
const REVISION: u64 = 2;

/// One recorded create, as the backend saw it: id, command, cwd, generation.
type SeenPlan = (String, String, String, u64);
/// What the backend records for the test to read back.
type Seen = std::sync::Arc<std::sync::Mutex<Vec<SeenPlan>>>;
/// A shared call counter.
type Calls = std::sync::Arc<AtomicU64>;

/// A fresh, private journal root per test. `0700`, under the test binary's own
/// directory, so nothing is shared between cases and no temp dir is assumed.
fn journal_root() -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let mut dir = std::env::current_exe().expect("test binary path");
    dir.pop();
    dir.pop();
    dir.push("host1-journal-roots");
    dir.push(format!("{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("journal root");
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).expect("0700");
    dir
}

/// The embedder's own consent ledger, holding one real human decision for the
/// allowance's change, revision and target. The host reads from this; it has no
/// way to write a decision of its own into it.
fn ledger_approving(target: &str, revision: u64, approver: &str) -> ConsentLedger {
    let mut ledger = ConsentLedger::new();
    ledger.record_for(
        ActKey::for_action(&act_for(target), CHANGE, revision),
        ConsentState::Approved {
            approver: approver.to_string(),
        },
    );
    ledger
}

/// Which act a fixture target names. These tests use exactly two: the bound
/// host, which is an egress, and anything else, which is the tool this
/// allowance spawns. pol7 has no act-blind fallback for any capability, so a
/// fixture that does not say which act it approves approves nothing.
fn act_for(target: &str) -> Action {
    if target == HOST || target == OTHER_HOST {
        Action::Egress {
            host: target.to_string(),
        }
    } else {
        Action::Spawn {
            tool: target.to_string(),
        }
    }
}

/// The decision for the ordinary positive case: approved by a human who is not
/// this worker, for this change, revision and target.
fn approved(target: &str) -> (ConsentLedger, ApprovalRecord) {
    let ledger = ledger_approving(target, REVISION, APPROVER);
    let record =
        ApprovalRecord::read_for(&ledger, CHANGE, REVISION, &act_for(target)).expect("a decision");
    (ledger, record)
}

/// The same decision, leaked so a test can hand out a `&ApprovalRecord` that
/// outlives the ledger it was read from. Test-only convenience; the host still
/// only ever sees a decision somebody recorded.
fn approval(target: &str) -> &'static ApprovalRecord {
    let (_ledger, record) = approved(target);
    Box::leak(Box::new(record))
}

/// A recorded decision whose approver is a blank string: somebody wrote it
/// down, nobody is named by it.
fn blank_approval(target: &str) -> &'static ApprovalRecord {
    let ledger = ledger_approving(target, REVISION, "");
    Box::leak(Box::new(
        ApprovalRecord::read_for(&ledger, CHANGE, REVISION, &act_for(target)).expect("a decision"),
    ))
}

/// A synthetic prober: it reports what the embedder said is confined here, and
/// launches nothing.
struct Probe {
    confined: BTreeSet<Capability>,
    /// How many times the enforcement probe actually ran. "Nothing was probed"
    /// is only provable from a counter.
    probes: Calls,
}

impl EnforcementVerifier for Probe {
    fn id(&self) -> VerifierId {
        VerifierId(VERIFIER.to_string())
    }
    fn probe(&self, _scope: &Scope, _platform: Platform) -> BTreeSet<Capability> {
        self.probes.fetch_add(1, Ordering::Relaxed);
        self.confined.clone()
    }
}

/// The same bootstrap, with the probe counter handed back.
fn bootstrap_counted(confined: &[Capability]) -> (EnforcementBootstrap, Calls) {
    let probes = counter();
    (
        EnforcementBootstrap::new(
            Box::new(Probe {
                confined: confined.iter().copied().collect(),
                probes: probes.clone(),
            }),
            Lifetime::from_millis(60_000).expect("lifetime"),
        ),
        probes,
    )
}

/// The D01 report that enables the orchestrator path: daemon answered, version
/// satisfies, every required verb observed, generation known.
fn enabling_report() -> CapabilityReport {
    CapabilityReport {
        verdicts: vec![Verdict {
            consumer: Consumer::Orchestrator,
            support: Support::Supported,
            basis: Basis::DaemonMeta,
        }],
        conflict: false,
        missing_verbs: Vec::new(),
        observed_generation: Some(GENERATION),
        cli_version: Some("0.11.4".into()),
        observed_version: Some("0.11.4".into()),
    }
}

/// The allowance the positive cases use, with one field at a time varied by the
/// negative ones. Every identifier an action is taken under lives here.
fn spec(operation: Operation) -> AllowanceSpec<'static> {
    AllowanceSpec {
        operation,
        task: TASK,
        role: ROLE,
        sid: SID,
        attempt: ATTEMPT,
        provider: PROVIDER,
        host: HOST,
        machine: MACHINE,
        session_id: SESSION,
        generation: GENERATION,
        command: COMMAND,
        args: &["-c", "true"],
        cwd: CWD,
        plan: PLAN,
        revision: REVISION,
        change: CHANGE,
        paid_call: true,
        // Delivery is asked for explicitly (pol4). The default allowance only
        // starts the tool.
        delivers: false,
        // And winding down is asked for explicitly too (pol6).
        winds_down: false,
    }
}

/// The same allowance, additionally asking for delivery authority.
fn spec_delivering(operation: Operation) -> AllowanceSpec<'static> {
    AllowanceSpec {
        delivers: true,
        ..spec(operation)
    }
}

/// The same allowance, asking for delivery **and** wind-down authority.
fn spec_winding_down(operation: Operation) -> AllowanceSpec<'static> {
    AllowanceSpec {
        winds_down: true,
        ..spec_delivering(operation)
    }
}

/// A wind-down decision recorded and read the act-aware way: its own
/// capability, its own target, no act-blind fallback.
fn wind_down_approval(approver: &str) -> &'static ApprovalRecord {
    wind_down_decision(ConsentState::Approved {
        approver: approver.to_string(),
    })
}

/// Any decision at all for the **stop** act — approved, refused or revoked.
fn wind_down_decision(state: ConsentState) -> &'static ApprovalRecord {
    verb_decision(WindDownVerb::Stop, state)
}

/// The same for one named verb. pol8 gives release and stop separate consent
/// targets, so a decision is always about one of them.
fn verb_decision(verb: WindDownVerb, state: ConsentState) -> &'static ApprovalRecord {
    let mut ledger = ConsentLedger::new();
    ledger.record_for(
        ActKey::for_action(
            &Action::WindDown {
                tool: COMMAND.to_string(),
                session: SessionRef::new(SESSION, GENERATION),
                verb,
                facts: WindDown::default(),
            },
            CHANGE,
            REVISION,
        ),
        state,
    );
    Box::leak(Box::new(
        ApprovalRecord::read_wind_down(&ledger, CHANGE, REVISION, COMMAND, verb)
            .expect("a decision"),
    ))
}

/// The **same decision about the same act**, read through the other spelling:
/// the act-named general reader `ApprovalRecord::read_for`, which pol7 calls
/// "the only read whose answer can authorise anything". J6QA F3: a refusal read
/// this way must refuse the wind-down exactly as `read_wind_down` does.
fn verb_decision_read_for(verb: WindDownVerb, state: ConsentState) -> &'static ApprovalRecord {
    let action = Action::WindDown {
        tool: COMMAND.to_string(),
        session: SessionRef::new(SESSION, GENERATION),
        verb,
        facts: WindDown::default(),
    };
    let mut ledger = ConsentLedger::new();
    ledger.record_for(ActKey::for_action(&action, CHANGE, REVISION), state);
    Box::leak(Box::new(
        ApprovalRecord::read_for(&ledger, CHANGE, REVISION, &action).expect("a decision"),
    ))
}

/// The consent target a delivery decision binds to.
fn delivery_target() -> String {
    format!("{DELIVER_TARGET_PREFIX}{COMMAND}")
}

/// A provider that answers one request correctly: acknowledgement, two ordered
/// chunks, one validated terminal for this attempt, usage not reported.
struct GoodProvider {
    /// Shared with the test: the handle takes the backend by value, so the
    /// count of what was really asked of the provider has to outlive it.
    runs: Calls,
}

impl ProviderBackend for GoodProvider {
    fn run(&mut self, _prompt: &str) -> Vec<ProviderFrame> {
        self.runs.fetch_add(1, Ordering::Relaxed);
        vec![
            ProviderFrame::Acknowledged {
                receipt: "r-1".into(),
            },
            ProviderFrame::Chunk {
                receipt: "r-1".into(),
                index: 0,
                text: "one ".into(),
            },
            ProviderFrame::Chunk {
                receipt: "r-1".into(),
                index: 1,
                text: "two".into(),
            },
            ProviderFrame::Terminal {
                receipt: "r-1".into(),
                task: TASK.into(),
                attempt: ATTEMPT.into(),
                text: "one two".into(),
                usage: None,
            },
        ]
    }
}

/// A provider that acknowledges and then loses contact after one chunk. Its
/// outcome is unresolved and is never a reason to send again (C05-R).
struct LossyProvider {
    runs: Calls,
}

impl ProviderBackend for LossyProvider {
    fn run(&mut self, _prompt: &str) -> Vec<ProviderFrame> {
        self.runs.fetch_add(1, Ordering::Relaxed);
        vec![
            ProviderFrame::Acknowledged {
                receipt: "r-1".into(),
            },
            ProviderFrame::Chunk {
                receipt: "r-1".into(),
                index: 0,
                text: "half".into(),
            },
            ProviderFrame::Disconnected,
        ]
    }
}

/// The synthetic session backend. Records every create it was actually asked
/// for — exact plan included — and can be told to answer created, conflict or
/// lost-acknowledgement.
/// One synthetic terminal: what it was sent, and what its screen shows. No
/// PTY, no process, no socket — a `Vec<String>` and two flags.
#[derive(Debug, Clone, PartialEq, Eq)]
struct FakeTerminal {
    session_id: String,
    generation: u64,
    delivered: Vec<String>,
    submits: u32,
    screen: Vec<String>,
}

impl FakeTerminal {
    fn new(session_id: &str, generation: u64) -> Self {
        Self {
            session_id: session_id.to_string(),
            generation,
            delivered: Vec::new(),
            submits: 0,
            screen: Vec::new(),
        }
    }
}

type Terminals = std::sync::Arc<std::sync::Mutex<Vec<FakeTerminal>>>;
type Listing = std::sync::Arc<std::sync::Mutex<Vec<SessionView>>>;

struct FakeSessions {
    answer: CreateAnswer,
    creates: std::sync::Arc<AtomicU64>,
    /// What the listing reports, for the reconcile path. Shared so a case can
    /// change what the server would say *after* the handle was built.
    listing: Listing,
    /// The exact plans this backend was handed, for identity assertions.
    seen: Seen,
    /// Per target id: the text delivered, whether a submit keystroke arrived,
    /// and the screen the session would show. Two targets so a case can prove
    /// the other one is untouched (D03-N).
    sessions: Terminals,
    /// How the next submit answers: `Some(true)` accepted, `Some(false)` not
    /// ready, `None` the acknowledgement is lost (D03-R).
    submit_answer: Option<bool>,
    /// `None` makes a screen read unobserved (D03-X).
    screen_answer: bool,
    /// The largest `lines` this backend was ever asked for, so the ceiling can
    /// be asserted from the outside.
    max_lines_asked: Calls,
    /// Every outward read this backend was asked for. A refusal that is real
    /// shows up here as a zero: no listing, no record lookup, nothing.
    lists: Calls,
    infos: Calls,
    /// How many times the **nondeleting** viewer path was entered (D04-CH).
    detaches: Calls,
    /// How many times the **destructive** path was entered. Every D04 refusal
    /// asserts this is zero: that is what "no stop was sent" means.
    stops: Calls,
    /// How the next detach answers. A detach never deletes under any answer.
    detach_answer: Option<bool>,
    /// How the next stop answers: `Some(true)` ended, `Some(false)` not yours,
    /// `None` the acknowledgement is lost (D04-R).
    stop_answer: Option<bool>,
    /// What the listing becomes once a stop's answer has been lost — how a
    /// re-used id is staged for D04-R. `None` leaves the listing as it was.
    after_lost_stop: Option<Vec<SessionView>>,
    /// The creation identity this backend reports (D04-R, pol10's witness).
    /// `None` is the trait default and what every pre-pol10 case here uses:
    /// a backend that supplies none leaves the re-use hole open and, from
    /// pol10 on, cannot stop on a record alone once its evidence has lapsed.
    creation_identity: Option<String>,
    /// Whether this backend mints an identity for a target it was not given an
    /// explicit one for (pol11 §4). `true` everywhere except the pol10 cases
    /// that exist **to** exercise a backend declaring nothing — those pass
    /// `born: None` to `d04_host` and must keep answering `None`, or the
    /// narrowing they pin would stop being measurable.
    mints_creation_identity: bool,
    /// How the next delivery answers: `Some(true)` landed, `Some(false)` the
    /// target was not writable, `None` **the text landed and the answer was
    /// lost** (D03-R). The default is `Some(true)`, so no existing case moves.
    deliver_answer: Option<bool>,
    /// Whether the delivery's text actually reaches the terminal. `true` is the
    /// ordinary case. `false` with `deliver_answer: None` is the other half of
    /// a lost answer: **nothing arrived and the caller cannot know it** — which
    /// is the case a re-send exists for.
    deliver_lands: bool,
}

impl SessionBackend for FakeSessions {
    /// **pol10's witness, from an observation.** The entry derives the witness
    /// from whatever this reports; a backend reporting `None` gets no witness,
    /// which is the honest state and not a zero.
    fn creation_identity(
        &mut self,
        machine: &str,
        session_id: &str,
        generation: u64,
    ) -> Option<String> {
        // **pol11 §4.** An explicit identity wins; otherwise this backend mints
        // the obvious one from the target it was asked about. Before pol11 the
        // default was `None`, and two cases that stop *after* their scope's
        // evidence has lapsed then refused `wind_down_unwitnessed` — correctly,
        // since a backend declaring nothing about its creations keeps exactly
        // pol9's authority. Minting it here restores those two cases without
        // changing a single assertion in either, and the `None` backend is
        // still covered where it belongs, in `session_client`.
        if let Some(explicit) = self.creation_identity.clone() {
            return Some(explicit);
        }
        self.mints_creation_identity
            .then(|| format!("mint:{machine}:{session_id}:{generation}"))
    }

    fn create_only(&mut self, plan: &PlannedSession) -> CreateAnswer {
        self.creates.fetch_add(1, Ordering::Relaxed);
        self.seen.lock().expect("lock").push((
            plan.session_id.to_string(),
            plan.command.to_string(),
            plan.cwd.to_string(),
            plan.generation,
        ));
        self.answer.clone()
    }

    fn list(&mut self, _host: &str) -> Option<Vec<SessionView>> {
        self.lists.fetch_add(1, Ordering::Relaxed);
        Some(self.listing.lock().expect("lock").clone())
    }

    fn deliver(
        &mut self,
        _machine: &str,
        session_id: &str,
        generation: u64,
        text: &str,
    ) -> Option<bool> {
        let mut sessions = self.sessions.lock().expect("lock");
        // Exact id *and* generation. A near-miss id is a different terminal and
        // a stale generation is not this one (D03-B, D03-X).
        let found = sessions
            .iter_mut()
            .find(|t| t.session_id == session_id && t.generation == generation)?;
        // The text goes onto the screen first, and only then the answer is
        // decided. That ordering is the whole point of the `None` case: the
        // delivery really happened and the caller cannot know it.
        if self.deliver_lands {
            found.delivered.push(text.to_string());
            found.screen.push(text.to_string());
        }
        self.deliver_answer
    }

    fn submit(&mut self, _machine: &str, session_id: &str, generation: u64) -> Option<bool> {
        let mut sessions = self.sessions.lock().expect("lock");
        let found = sessions
            .iter_mut()
            .find(|t| t.session_id == session_id && t.generation == generation)?;
        found.submits += 1;
        if matches!(self.submit_answer, Some(true)) {
            // The command ran and said something only it could say.
            found.screen.push("done: marker-1".to_string());
        }
        self.submit_answer
    }

    fn read_screen(
        &mut self,
        _machine: &str,
        session_id: &str,
        generation: u64,
        lines: u32,
    ) -> Option<ScreenRead> {
        self.max_lines_asked
            .fetch_max(u64::from(lines), Ordering::Relaxed);
        if !self.screen_answer {
            return None;
        }
        let sessions = self.sessions.lock().expect("lock");
        let found = sessions
            .iter()
            .find(|t| t.session_id == session_id && t.generation == generation)?;
        Some(ScreenRead {
            machine: MACHINE.into(),
            session_id: found.session_id.clone(),
            generation: found.generation,
            lines: found
                .screen
                .iter()
                .rev()
                .take(lines as usize)
                .rev()
                .cloned()
                .collect(),
        })
    }

    fn detach_viewer(&mut self, _machine: &str, session_id: &str, generation: u64) -> Option<bool> {
        self.detaches.fetch_add(1, Ordering::Relaxed);
        // Deliberately deletes nothing: the terminal and the listing entry are
        // both left exactly as they were. A backend that removed anything here
        // would be implementing a stop, which is the D04-CH failure.
        let sessions = self.sessions.lock().expect("lock");
        if !sessions
            .iter()
            .any(|t| t.session_id == session_id && t.generation == generation)
        {
            return Some(false);
        }
        drop(sessions);
        self.detach_answer
    }

    fn stop_owned(&mut self, machine: &str, session_id: &str, generation: u64) -> Option<bool> {
        self.stops.fetch_add(1, Ordering::Relaxed);
        if self.stop_answer.is_none() {
            // The answer was lost. Whether the session ended is unknown, and
            // the id may since have been re-used.
            if let Some(next) = self.after_lost_stop.take() {
                *self.listing.lock().expect("lock") = next;
            }
            return None;
        }
        if matches!(self.stop_answer, Some(true)) {
            // Exactly this id at exactly this generation, and nothing else: a
            // neighbour session and the shared service are untouched.
            self.sessions
                .lock()
                .expect("lock")
                .retain(|t| !(t.session_id == session_id && t.generation == generation));
            self.listing.lock().expect("lock").retain(|r| {
                !(r.machine == machine && r.session_id == session_id && r.generation == generation)
            });
        }
        self.stop_answer
    }

    fn info(&mut self, machine: &str, session_id: &str, generation: u64) -> Option<SessionView> {
        self.infos.fetch_add(1, Ordering::Relaxed);
        self.listing
            .lock()
            .expect("lock")
            .iter()
            .find(|r| {
                r.machine == machine && r.session_id == session_id && r.generation == generation
            })
            .cloned()
    }
}

fn counter() -> Calls {
    std::sync::Arc::new(AtomicU64::new(0))
}

fn trusted<'a>(
    root: &'a std::path::Path,
    confined: &[Capability],
    decision: Option<&'a ApprovalRecord>,
) -> TrustedBootstrap<'a> {
    trusted_counted(root, confined, decision).0
}

/// The same trusted bootstrap, with the enforcement probe's call counter handed
/// back: "nothing was probed" is only provable from a counter.
fn trusted_counted<'a>(
    root: &'a std::path::Path,
    confined: &[Capability],
    decision: Option<&'a ApprovalRecord>,
) -> (TrustedBootstrap<'a>, Calls) {
    let (boot, probes) = bootstrap_counted(confined);
    let t = TrustedBootstrap {
        platform: Platform::Linux,
        trusted: Box::leak(Box::new([VerifierId(VERIFIER.to_string())])),
        clock: None,
        bootstrap: boot,
        lifetime: Lifetime::from_millis(60_000).expect("lifetime"),
        journal_root: root,
        current_plan: PlanBoard {
            plan: PLAN,
            revision: REVISION,
        },
        decision,
        delivery_decision: None,
        wind_down_decision: None,
    };
    (t, probes)
}

/// A trusted bootstrap for a handle that may **both** start the tool and type
/// into it: two decisions, two targets, one change. The probe must confine
/// `ProcessInput` as well, or the delivery is not enforceable.
fn delivering(root: &std::path::Path) -> TrustedBootstrap<'_> {
    delivering_counted(root).0
}

/// A trusted bootstrap for a handle that may start the tool, type into it and
/// wind it down: three decisions, three targets, one change.
fn winding_down(root: &std::path::Path) -> TrustedBootstrap<'_> {
    let mut t = delivering(root);
    t.wind_down_decision = Some(wind_down_approval(APPROVER));
    t
}

fn delivering_counted(root: &std::path::Path) -> (TrustedBootstrap<'_>, Calls) {
    let (mut t, probes) = trusted_counted(
        root,
        &[Capability::ProcessTool, Capability::ProcessInput],
        Some(approval(COMMAND)),
    );
    t.delivery_decision = Some(delivery_approval(APPROVER));
    (t, probes)
}

/// A delivery decision recorded and read the **act-aware** way (pol5): keyed by
/// capability as well as by change, revision and target. The act-blind spelling
/// of the same target is a different decision, and is not this one.
fn delivery_decision(state: ConsentState) -> &'static ApprovalRecord {
    let mut ledger = ConsentLedger::new();
    ledger.record_for(
        ActKey::for_action(
            &Action::Deliver {
                tool: COMMAND.to_string(),
            },
            CHANGE,
            REVISION,
        ),
        state,
    );
    Box::leak(Box::new(
        ApprovalRecord::read_delivery(&ledger, CHANGE, REVISION, COMMAND).expect("a decision"),
    ))
}

fn delivery_approval(approver: &str) -> &'static ApprovalRecord {
    let mut ledger = ConsentLedger::new();
    ledger.record_for(
        ActKey::for_action(
            &Action::Deliver {
                tool: COMMAND.to_string(),
            },
            CHANGE,
            REVISION,
        ),
        ConsentState::Approved {
            approver: approver.to_string(),
        },
    );
    Box::leak(Box::new(
        ApprovalRecord::read_delivery(&ledger, CHANGE, REVISION, COMMAND).expect("a decision"),
    ))
}

// =========================================================================
// C05 — the positive provider case, and what one approval buys
// =========================================================================

#[test]
fn an_allowed_dispatch_reaches_the_provider_once_and_returns_a_real_receipt() {
    let root = journal_root();
    let runs = counter();
    let mut host = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(&root, &[Capability::Egress], Some(approval(HOST))),
        GoodProvider { runs: runs.clone() },
    )
    .expect("the allowance is enforceable and approved");

    let report = host.dispatch("do the thing", true);

    assert_eq!(
        report,
        DispatchReport::Completed {
            receipt: "r-1".into(),
            text: "one two".into(),
            chunks: vec!["one ".into(), "two".into()],
            // The provider reported nothing, so usage is unconfirmed — not 0.
            usage: None,
        },
        "a validated terminal is the only thing that completes a run"
    );
    // Nonzero and exactly one: the send really happened, once.
    assert_eq!(runs.load(Ordering::Relaxed), 1);
    assert_eq!(host.sends(), 1);
}

#[test]
fn a_second_handle_over_the_same_journal_does_not_dispatch_again() {
    let root = journal_root();
    let first = counter();
    let mut host = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(&root, &[Capability::Egress], Some(approval(HOST))),
        GoodProvider {
            runs: first.clone(),
        },
    )
    .expect("enforceable");
    assert!(matches!(
        host.dispatch("first", true),
        DispatchReport::Completed { .. }
    ));
    assert_eq!(first.load(Ordering::Relaxed), 1);
    drop(host);

    // An independent reopen: a brand new handle, a new engine, a new policy
    // probe, the same journal root. Every in-memory guard is gone; the journal
    // is not.
    let second = counter();
    let mut reopened = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(&root, &[Capability::Egress], Some(approval(HOST))),
        GoodProvider {
            runs: second.clone(),
        },
    )
    .expect("enforceable");

    let report = reopened.dispatch("second", true);

    assert!(
        matches!(
            report,
            DispatchReport::Unresolved { .. } | DispatchReport::Refused { .. }
        ),
        "the journal already records this attempt: {report:?}"
    );
    assert_eq!(
        second.load(Ordering::Relaxed),
        0,
        "a reopen must not reach the provider at all"
    );
    assert_eq!(reopened.sends(), 0);
}

#[test]
fn an_exact_replay_through_a_fresh_handle_sends_nothing() {
    let root = journal_root();
    let runs = counter();
    let mut host = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(&root, &[Capability::Egress], Some(approval(HOST))),
        LossyProvider { runs: runs.clone() },
    )
    .expect("enforceable");
    // The first call is dispatched and its outcome is not settled.
    assert!(matches!(
        host.dispatch("same prompt", true),
        DispatchReport::Interrupted { .. } | DispatchReport::Unresolved { .. }
    ));
    assert_eq!(runs.load(Ordering::Relaxed), 1);

    // The identical request again, through the same handle: not a retry path.
    let replay = host.dispatch("same prompt", true);

    assert!(
        matches!(replay, DispatchReport::Unresolved { .. }),
        "an unsettled dispatch is never repeated: {replay:?}"
    );
    assert_eq!(runs.load(Ordering::Relaxed), 1, "still exactly one send");
}

// =========================================================================
// The denials — each one before anything is attempted
// =========================================================================

#[test]
fn an_unconfined_host_yields_no_handle_and_no_dispatch() {
    let root = journal_root();
    let runs = counter();
    // The prober finds nothing confined: C07-X, zero workers, zero sends.
    let denial = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(&root, &[], Some(approval(HOST))),
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("nothing is enforced here");

    assert!(
        matches!(denial, HostDenial::EnforcementUnavailable { .. }),
        "{denial:?}"
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
}

#[test]
fn an_unanswered_approval_is_not_an_approval() {
    let root = journal_root();
    let runs = counter();
    let denial = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        // No recorded human decision for the change.
        trusted(&root, &[Capability::Egress], None),
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("silence is not consent");

    assert!(
        matches!(denial, HostDenial::AwaitingApproval { .. }),
        "{denial:?}"
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
}

#[test]
fn a_session_allowance_cannot_dispatch_a_provider() {
    let root = journal_root();
    let runs = counter();
    let denial = ProviderHost::bootstrap(
        // The allowance declares a session creation, and nothing else.
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(
            &root,
            &[Capability::Egress, Capability::ProcessTool],
            Some(approval(HOST)),
        ),
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("the operation is not the one allowed");

    assert_eq!(
        denial,
        HostDenial::UnsupportedOperation {
            allowed: Operation::SessionCreate,
            attempted: Operation::ProviderDispatch,
        }
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
}

#[test]
fn an_unreadable_journal_is_never_read_as_an_empty_one() {
    let runs = counter();
    let mut missing = journal_root();
    missing.push("not-a-directory-here");
    let denial = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(&missing, &[Capability::Egress], Some(approval(HOST))),
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("an absent journal root is not an absent attempt");

    assert!(
        matches!(denial, HostDenial::JournalUnavailable { .. }),
        "{denial:?}"
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
}

#[test]
fn evidence_for_another_capability_is_not_authority_for_this_one() {
    let root = journal_root();
    let runs = counter();
    // Something *is* confined here — just not egress.
    let denial = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(&root, &[Capability::ProcessTool], Some(approval(HOST))),
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("a process-tool probe says nothing about egress");

    assert!(
        matches!(
            denial,
            HostDenial::PolicyDenied { .. } | HostDenial::EnforcementUnavailable { .. }
        ),
        "{denial:?}"
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
}

#[test]
fn a_zero_lifetime_is_refused_rather_than_defaulted() {
    let root = journal_root();
    let runs = counter();
    let mut bootstrap = trusted(&root, &[Capability::Egress], Some(approval(HOST)));
    let Err(_) = Lifetime::from_millis(0) else {
        panic!("a zero lifetime must not be representable");
    };
    // The ceiling itself is the smallest representable one; the applicant then
    // asks for more than the bootstrap allows and is narrowed, never widened.
    bootstrap.lifetime = Lifetime::from_millis(600_000).expect("lifetime");
    let host = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        bootstrap,
        GoodProvider { runs: runs.clone() },
    );
    assert!(host.is_ok(), "a narrowed lifetime is still a lifetime");
}

#[test]
fn expired_evidence_dispatches_nothing() {
    let root = journal_root();
    let runs = counter();
    let mut t = trusted(&root, &[Capability::Egress], Some(approval(HOST)));
    // One millisecond of authority, taken from the bootstrap ceiling, so the
    // expiry is the engine's own clock and not a retry loop.
    t.bootstrap = EnforcementBootstrap::new(
        Box::new(Probe {
            confined: [Capability::Egress].into_iter().collect(),
            probes: counter(),
        }),
        Lifetime::from_millis(1).expect("lifetime"),
    );
    t.lifetime = Lifetime::from_millis(1).expect("lifetime");
    let mut host = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        t,
        GoodProvider { runs: runs.clone() },
    )
    .expect("enforceable at the moment it was probed");

    std::thread::sleep(std::time::Duration::from_millis(30));
    let report = host.dispatch("too late", true);

    assert_eq!(
        report,
        DispatchReport::Refused {
            reason: "not_enforceable"
        },
        "authority that has elapsed is not authority"
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
    assert_eq!(host.sends(), 0);
}

// =========================================================================
// D02 — session creation
// =========================================================================

fn sessions(answer: CreateAnswer, listing: Vec<SessionView>) -> (FakeSessions, Calls, Seen) {
    let (backend, creates, seen, _reads) = sessions_counted(answer, listing);
    (backend, creates, seen)
}

/// Every outward read counted as well: `(backend, creates, seen, reads)`.
/// `reads` is the pair `(lists, infos)` — what the backend was actually asked
/// to look up, which is the only honest evidence that a refusal touched
/// nothing.
#[allow(clippy::type_complexity)]
fn sessions_counted(
    answer: CreateAnswer,
    listing: Vec<SessionView>,
) -> (FakeSessions, Calls, Seen, (Calls, Calls)) {
    let creates = counter();
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let lists = counter();
    let infos = counter();
    (
        FakeSessions {
            answer,
            creates: creates.clone(),
            listing: std::sync::Arc::new(std::sync::Mutex::new(listing)),
            seen: seen.clone(),
            sessions: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
            submit_answer: Some(true),
            screen_answer: true,
            max_lines_asked: counter(),
            lists: lists.clone(),
            infos: infos.clone(),
            detaches: counter(),
            stops: counter(),
            detach_answer: Some(true),
            stop_answer: Some(true),
            after_lost_stop: None,
            creation_identity: None,
            mints_creation_identity: true,
            deliver_answer: Some(true),
            deliver_lands: true,
        },
        creates,
        seen,
        (lists, infos),
    )
}

/// The session as the server would report it once the allowance's create
/// succeeded: this attempt's, unprotected, ready.
fn created_view() -> SessionView {
    SessionView {
        machine: MACHINE.into(),
        session_id: SESSION.into(),
        generation: GENERATION,
        created_for: Some((TASK.into(), ATTEMPT.into())),
        protected: false,
        ready: Some(true),
    }
}

#[test]
fn an_allowed_creation_reaches_the_backend_once_with_exactly_the_allowed_plan() {
    let root = journal_root();
    let (backend, creates, seen) = sessions(CreateAnswer::Created, vec![created_view()]);
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(&root, &[Capability::ProcessTool], Some(approval(COMMAND))),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable and approved");

    let report = host.create();

    assert_eq!(
        report,
        CreateReport::Created {
            machine: MACHINE.into(),
            session_id: SESSION.into(),
            generation: GENERATION,
            task: TASK.into(),
            attempt: ATTEMPT.into(),
        }
    );
    assert_eq!(creates.load(Ordering::Relaxed), 1);
    assert_eq!(
        *seen.lock().expect("lock"),
        vec![(SESSION.into(), COMMAND.into(), CWD.into(), GENERATION)],
        "the backend was asked for exactly the allowed session, command and cwd"
    );
}

#[test]
fn a_second_creation_through_an_independent_reopen_creates_nothing() {
    let root = journal_root();
    let (backend, first, _) = sessions(CreateAnswer::Created, vec![created_view()]);
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(&root, &[Capability::ProcessTool], Some(approval(COMMAND))),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable");
    assert!(matches!(host.create(), CreateReport::Created { .. }));
    assert_eq!(first.load(Ordering::Relaxed), 1);
    drop(host);

    let (backend, second, _) = sessions(CreateAnswer::Created, vec![created_view()]);
    let mut reopened = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(&root, &[Capability::ProcessTool], Some(approval(COMMAND))),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable");

    let report = reopened.create();

    assert!(
        matches!(
            report,
            CreateReport::Refused { .. } | CreateReport::Unresolved { .. }
        ),
        "the journal already holds this id: {report:?}"
    );
    assert_eq!(
        second.load(Ordering::Relaxed),
        0,
        "a reopen must not create a second session"
    );
}

#[test]
fn a_lost_acknowledgement_is_reconciled_by_reading_not_by_creating_again() {
    let root = journal_root();
    // The create was sent and its receipt never arrived (D02-R); the listing
    // shows the session really exists and names this attempt.
    let (backend, creates, _) = sessions(CreateAnswer::Unknown, vec![created_view()]);
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(&root, &[Capability::ProcessTool], Some(approval(COMMAND))),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable");

    assert_eq!(
        host.create(),
        CreateReport::Unresolved {
            reason: "create_ack"
        }
    );
    assert_eq!(creates.load(Ordering::Relaxed), 1);

    let reconciled = host.reconcile();

    assert!(
        !matches!(
            reconciled,
            CreateReport::Unresolved {
                reason: "create_ack"
            }
        ),
        "reading the listing is what settles it: {reconciled:?}"
    );
    assert_eq!(
        creates.load(Ordering::Relaxed),
        1,
        "reconciling never creates"
    );
}

#[test]
fn an_ambiguous_listing_is_not_resolved_by_picking_one() {
    let root = journal_root();
    // Same id, a different generation, plus a near-miss id: nothing here
    // identifies the allowance's session, so ownership stays unproven.
    let other_generation = SessionView {
        generation: GENERATION + 1,
        ..created_view()
    };
    let prefix_only = SessionView {
        session_id: format!("{SESSION}-extra"),
        ..created_view()
    };
    let (backend, creates, _) =
        sessions(CreateAnswer::Unknown, vec![other_generation, prefix_only]);
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(&root, &[Capability::ProcessTool], Some(approval(COMMAND))),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable");
    assert_eq!(
        host.create(),
        CreateReport::Unresolved {
            reason: "create_ack"
        }
    );

    let reconciled = host.reconcile();

    assert!(
        matches!(
            reconciled,
            CreateReport::Refused { .. } | CreateReport::Unresolved { .. }
        ),
        "neither row is this session: {reconciled:?}"
    );
    assert_eq!(
        creates.load(Ordering::Relaxed),
        1,
        "still exactly one create"
    );
}

#[test]
fn an_id_already_held_is_never_overwritten() {
    let root = journal_root();
    let (backend, creates, _) = sessions(CreateAnswer::Conflict, vec![created_view()]);
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(&root, &[Capability::ProcessTool], Some(approval(COMMAND))),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable");

    assert_eq!(
        host.create(),
        CreateReport::Refused {
            reason: "id_already_held"
        }
    );
    assert_eq!(creates.load(Ordering::Relaxed), 1);
}

#[test]
fn a_provider_allowance_cannot_create_a_session() {
    let root = journal_root();
    let (backend, creates, _) = sessions(CreateAnswer::Created, vec![created_view()]);
    let denial = SessionHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(&root, &[Capability::ProcessTool], Some(approval(COMMAND))),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect_err("the operation is not the one allowed");

    assert_eq!(
        denial,
        HostDenial::UnsupportedOperation {
            allowed: Operation::ProviderDispatch,
            attempted: Operation::SessionCreate,
        }
    );
    assert_eq!(creates.load(Ordering::Relaxed), 0);
}

#[test]
fn a_dead_daemon_creates_nothing_however_well_authorised() {
    let root = journal_root();
    // The binary was found and printed a satisfying version; /api/meta was
    // never answered. Installed, service down — enables nothing (D01-B, D02-X).
    let cli_only = CapabilityReport {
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
    };
    let (backend, creates, _) = sessions(CreateAnswer::Created, vec![created_view()]);
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(&root, &[Capability::ProcessTool], Some(approval(COMMAND))),
        &cli_only,
        Consumer::Orchestrator,
        backend,
    )
    .expect("the policy side is fine; the daemon is not");

    assert_eq!(
        host.create(),
        CreateReport::Refused {
            reason: "preflight_not_established"
        }
    );
    assert_eq!(creates.load(Ordering::Relaxed), 0);
}

#[test]
fn an_allowance_for_another_host_is_a_separate_authority() {
    let root = journal_root();
    let runs = counter();
    let mut elsewhere = spec(Operation::ProviderDispatch);
    elsewhere.host = OTHER_HOST;
    let mut host = ProviderHost::bootstrap(
        Allowance::new(elsewhere),
        // Its own decision, for its own host — that is what makes it a separate
        // authority rather than an extension of the first.
        trusted(&root, &[Capability::Egress], Some(approval(OTHER_HOST))),
        GoodProvider { runs: runs.clone() },
    )
    .expect("its own host is confined and approved");

    // It works — for its own host. What it cannot do is inherit or widen the
    // first allowance's: a different host is a different grant, a different
    // binding and a different consent target, all derived here from the
    // allowance and none of them replaceable per call.
    assert!(matches!(
        host.dispatch("to the other host", true),
        DispatchReport::Completed { .. }
    ));
    assert_eq!(runs.load(Ordering::Relaxed), 1);
}

// =========================================================================
// HostReview B1 — reconciliation is an authorised act, not a free read
// =========================================================================

#[test]
fn a_reconcile_with_nothing_in_flight_touches_no_backend() {
    let root = journal_root();
    let (backend, creates, _, (lists, infos)) =
        sessions_counted(CreateAnswer::Created, vec![created_view()]);
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(&root, &[Capability::ProcessTool], Some(approval(COMMAND))),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable");

    // Nothing was ever sent, so there is nothing to reconcile and no reason to
    // look: a listing here would be an outward call made on the strength of a
    // caller's curiosity rather than a creation this handle issued.
    let report = host.reconcile();

    assert!(matches!(report, CreateReport::Refused { .. }), "{report:?}");
    assert_eq!(lists.load(Ordering::Relaxed), 0, "no listing was made");
    assert_eq!(infos.load(Ordering::Relaxed), 0);
    assert_eq!(creates.load(Ordering::Relaxed), 0);
}

#[test]
fn a_fresh_handle_never_adopts_a_listed_session() {
    let root = journal_root();
    // A first handle creates and loses the ack; the journal records the
    // reservation.
    let (backend, first, _, _) = sessions_counted(CreateAnswer::Unknown, vec![created_view()]);
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(&root, &[Capability::ProcessTool], Some(approval(COMMAND))),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable");
    assert_eq!(
        host.create(),
        CreateReport::Unresolved {
            reason: "create_ack"
        }
    );
    assert_eq!(first.load(Ordering::Relaxed), 1);
    drop(host);

    // A new process would see the listing claim the session belongs to this
    // attempt. That claim is the server's, not evidence this handle created
    // anything, and it must not become ownership.
    let (backend, creates, _, (lists, infos)) =
        sessions_counted(CreateAnswer::Created, vec![created_view()]);
    let mut reopened = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(&root, &[Capability::ProcessTool], Some(approval(COMMAND))),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable");

    let report = reopened.reconcile();

    assert!(
        matches!(report, CreateReport::Refused { .. }),
        "a listing is not ownership: {report:?}"
    );
    assert_eq!(lists.load(Ordering::Relaxed), 0, "and it is not even read");
    assert_eq!(infos.load(Ordering::Relaxed), 0);
    assert_eq!(creates.load(Ordering::Relaxed), 0);
}

/// What the durable journal says about this attempt's creation gate. Read with
/// the public store API, from the root the handle was given — the real file, not
/// a report the handle made about itself.
fn submit_stage(root: &std::path::Path) -> String {
    let journal = aigentry_runtime::attempt_store::Journal::open(root).expect("journal opens");
    format!("{:?}", journal.status(TASK, ATTEMPT, "submit"))
}

fn create_stage(root: &std::path::Path) -> String {
    let journal = aigentry_runtime::attempt_store::Journal::open(root).expect("journal opens");
    format!("{:?}", journal.status(TASK, ATTEMPT, "create"))
}

#[test]
fn a_lost_ack_leaves_the_journal_pending_and_a_good_reconcile_completes_it() {
    let root = journal_root();
    let (backend, creates, _, (lists, _)) =
        sessions_counted(CreateAnswer::Unknown, vec![created_view()]);
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(&root, &[Capability::ProcessTool], Some(approval(COMMAND))),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable");

    assert_eq!(
        host.create(),
        CreateReport::Unresolved {
            reason: "create_ack"
        }
    );
    assert_eq!(creates.load(Ordering::Relaxed), 1);
    // Reserved, never confirmed: the gate is Pending, and that is what makes a
    // second create refuse.
    assert_eq!(create_stage(&root), "Ok(Pending)");

    // The listing shows the session really exists and names this attempt, and
    // the evidence is live: this is the one path that may settle it.
    let report = host.reconcile();

    assert_eq!(
        report,
        CreateReport::Created {
            machine: MACHINE.into(),
            session_id: SESSION.into(),
            generation: GENERATION,
            task: TASK.into(),
            attempt: ATTEMPT.into(),
        }
    );
    assert_eq!(lists.load(Ordering::Relaxed), 1, "settled by reading, once");
    assert_eq!(creates.load(Ordering::Relaxed), 1, "and never by creating");
    // A confirmation outranks the earlier adjudication: the gate is closed, so
    // the store and reality no longer diverge (C09).
    assert_eq!(create_stage(&root), "Ok(Completed)");
}

// =========================================================================
// Trust list, blank identities, and what a default must not supply
// =========================================================================

#[test]
fn a_prober_outside_the_trust_list_establishes_nothing() {
    let root = journal_root();
    let runs = counter();
    let mut t = trusted(&root, &[Capability::Egress], Some(approval(HOST)));
    // The prober answers `deny-probe`; this engine trusts only another id.
    t.trusted = Box::leak(Box::new([VerifierId("someone-else".to_string())]));
    let denial = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        t,
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("an untrusted prober is not evidence");

    assert!(
        matches!(denial, HostDenial::EnforcementUnavailable { .. }),
        "{denial:?}"
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
}

#[test]
fn a_blank_identifier_is_named_rather_than_guessed_at() {
    let root = journal_root();
    for (field, mutate) in [
        (
            "task",
            (|s: &mut AllowanceSpec<'static>| s.task = "") as fn(&mut AllowanceSpec<'static>),
        ),
        ("attempt", |s| s.attempt = ""),
        ("provider", |s| s.provider = ""),
        ("host", |s| s.host = ""),
    ] {
        let mut blank = spec(Operation::ProviderDispatch);
        mutate(&mut blank);
        let runs = counter();
        let denial = ProviderHost::bootstrap(
            Allowance::new(blank),
            trusted(&root, &[Capability::Egress], Some(approval(HOST))),
            GoodProvider { runs: runs.clone() },
        )
        .expect_err("a blank identifier names nothing");

        // Asserted as behaviour, not as a variant name, so this case runs
        // unchanged against the pre-fix tree: a blank identifier must stop the
        // bootstrap, whatever the refusal is called. `field` names which one.
        assert!(
            format!("{denial:?}").contains(field),
            "the empty field is reported as itself: {field} / {denial:?}"
        );
        assert_eq!(runs.load(Ordering::Relaxed), 0);
    }
}

#[test]
fn a_blank_approver_is_not_a_decision() {
    let root = journal_root();
    let runs = counter();
    let denial = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(&root, &[Capability::Egress], Some(blank_approval(HOST))),
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("nobody approved this");

    assert!(format!("{denial:?}").contains("approver"), "{denial:?}");
    assert_eq!(runs.load(Ordering::Relaxed), 0);
}

#[test]
fn a_blank_session_identity_is_refused_before_the_journal_is_opened() {
    let root = journal_root();
    let mut blank = spec(Operation::SessionCreate);
    blank.session_id = "";
    let (backend, creates, _, (lists, _)) = sessions_counted(CreateAnswer::Created, vec![]);
    let denial = SessionHost::bootstrap(
        Allowance::new(blank),
        trusted(&root, &[Capability::ProcessTool], Some(approval(COMMAND))),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect_err("a session with no id is not a session");

    assert!(format!("{denial:?}").contains("session_id"), "{denial:?}");
    assert_eq!(creates.load(Ordering::Relaxed), 0);
    assert_eq!(lists.load(Ordering::Relaxed), 0);
}

// =========================================================================
// Host2Review fix 1 — expiry, on a clock the test owns
// =========================================================================

/// A monotonic clock the test advances by hand. Monotonic because it only ever
/// moves forward, and shared so the handle and the test read the same one.
#[derive(Clone)]
struct TestClock {
    ms: std::sync::Arc<AtomicU64>,
}

impl TestClock {
    fn new() -> Self {
        Self { ms: counter() }
    }
    /// Move time forward. Nothing here can move it back.
    fn advance(&self, ms: u64) {
        self.ms.fetch_add(ms, Ordering::Relaxed);
    }
}

impl MonotonicClock for TestClock {
    fn now_ms(&self) -> u64 {
        self.ms.load(Ordering::Relaxed)
    }
}

/// The same trusted bootstrap, with a clock the test drives and an evidence
/// lifetime of exactly `ms`.
fn trusted_clocked<'a>(
    root: &'a std::path::Path,
    confined: &[Capability],
    clock: &TestClock,
    ms: u64,
) -> TrustedBootstrap<'a> {
    let target = if confined.contains(&Capability::Egress) {
        HOST
    } else {
        COMMAND
    };
    let mut t = trusted(root, confined, Some(approval(target)));
    t.bootstrap = EnforcementBootstrap::new(
        Box::new(Probe {
            confined: confined.iter().copied().collect(),
            probes: counter(),
        }),
        Lifetime::from_millis(ms).expect("lifetime"),
    );
    t.lifetime = Lifetime::from_millis(ms).expect("lifetime");
    t.clock = Some(Box::new(clock.clone()));
    t
}

#[test]
fn one_tick_before_the_boundary_is_still_honoured() {
    let root = journal_root();
    let clock = TestClock::new();
    let runs = counter();
    let mut host = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted_clocked(&root, &[Capability::Egress], &clock, 1_000),
        GoodProvider { runs: runs.clone() },
    )
    .expect("enforceable");

    // One millisecond short of the expiry: authority still stands, exactly.
    clock.advance(999);
    let report = host.dispatch("in time", true);

    assert!(
        matches!(report, DispatchReport::Completed { .. }),
        "evidence that has not expired is still authority: {report:?}"
    );
    assert_eq!(runs.load(Ordering::Relaxed), 1);
}

#[test]
fn exactly_at_the_boundary_is_refused_with_no_backend_call() {
    let root = journal_root();
    let clock = TestClock::new();
    let runs = counter();
    let mut host = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted_clocked(&root, &[Capability::Egress], &clock, 1_000),
        GoodProvider { runs: runs.clone() },
    )
    .expect("enforceable");

    // The boundary itself. "Expires at" is not "valid at".
    clock.advance(1_000);
    let report = host.dispatch("on the dot", true);

    assert_eq!(
        report,
        DispatchReport::Refused {
            reason: "not_enforceable"
        }
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
    assert_eq!(host.sends(), 0);
}

#[test]
fn after_the_boundary_is_refused_with_no_backend_call() {
    let root = journal_root();
    let clock = TestClock::new();
    let runs = counter();
    let mut host = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted_clocked(&root, &[Capability::Egress], &clock, 1_000),
        GoodProvider { runs: runs.clone() },
    )
    .expect("enforceable");

    clock.advance(1_001);
    let report = host.dispatch("too late", true);

    assert_eq!(
        report,
        DispatchReport::Refused {
            reason: "not_enforceable"
        }
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
    assert_eq!(host.sends(), 0);
}

#[test]
fn expiry_between_a_create_and_its_reconcile_refuses_the_reconcile() {
    let root = journal_root();
    let clock = TestClock::new();
    let (backend, creates, _, (lists, infos)) =
        sessions_counted(CreateAnswer::Unknown, vec![created_view()]);
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted_clocked(&root, &[Capability::ProcessTool], &clock, 1_000),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable");

    // The create is made while the evidence is live; its ack is lost.
    assert_eq!(
        host.create(),
        CreateReport::Unresolved {
            reason: "create_ack"
        }
    );
    assert_eq!(creates.load(Ordering::Relaxed), 1);

    // Time passes — by the test's own hand, not by waiting.
    clock.advance(1_001);
    let report = host.reconcile();

    assert_eq!(
        report,
        CreateReport::Refused {
            reason: "not_enforceable"
        },
        "a reconcile after expiry is unauthorised"
    );
    assert_eq!(lists.load(Ordering::Relaxed), 0, "no listing was made");
    assert_eq!(infos.load(Ordering::Relaxed), 0, "no record was read");
    assert_eq!(creates.load(Ordering::Relaxed), 1);
}

// =========================================================================
// C08 — user approval, through this entry
// =========================================================================

/// The bootstrap with an explicit current plan board, so the board the
/// approval was given against and the board that is current now can differ.
fn trusted_on_board<'a>(
    root: &'a std::path::Path,
    confined: &[Capability],
    decision: Option<&'a ApprovalRecord>,
    board: PlanBoard,
) -> TrustedBootstrap<'a> {
    let mut t = trusted(root, confined, decision);
    t.current_plan = board;
    t
}

/// C08-B / note 4: the approval was given against plan 4 revision 2; the
/// current board is 5/3. The work is otherwise identical.
#[test]
fn an_approval_for_an_earlier_plan_does_not_authorise_the_current_one() {
    let root = journal_root();
    let runs = counter();
    let host = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted_on_board(
            &root,
            &[Capability::Egress],
            Some(approval(HOST)),
            PlanBoard {
                plan: PLAN + 1,
                revision: REVISION + 1,
            },
        ),
        GoodProvider { runs: runs.clone() },
    );

    match host {
        Err(denial) => assert!(
            matches!(
                denial,
                HostDenial::AwaitingApproval { .. }
                    | HostDenial::PolicyDenied { .. }
                    | HostDenial::ApprovalUnusable { .. }
            ),
            "{denial:?}"
        ),
        Ok(mut live) => {
            let report = live.dispatch("on the new board", true);
            assert!(
                matches!(report, DispatchReport::Refused { .. }),
                "an approval for plan {PLAN} is not approval for plan {}: {report:?}",
                PLAN + 1
            );
        }
    }
    assert_eq!(runs.load(Ordering::Relaxed), 0, "nothing was sent");
}

/// C08-B: the approval named one external send target; this run sends
/// somewhere else. Only this run waits, and the new impact is named.
#[test]
fn a_changed_send_target_waits_for_its_own_decision() {
    let root = journal_root();
    let runs = counter();
    let mut elsewhere = spec(Operation::ProviderDispatch);
    elsewhere.host = OTHER_HOST;
    // The human approved sending to HOST, and nothing else.
    let denial = ProviderHost::bootstrap(
        Allowance::new(elsewhere),
        trusted(&root, &[Capability::Egress], Some(approval(HOST))),
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("a decision about one target is not a decision about another");

    // Only this run stops, and the refusal names what is new about it: the
    // decision on record is about another target.
    match &denial {
        HostDenial::AwaitingApproval { change } => assert_eq!(change, CHANGE),
        HostDenial::ApprovalUnusable { reason } => {
            assert_eq!(*reason, "approval_for_another_target")
        }
        other => panic!("the new impact must be named and waited on: {other:?}"),
    }
    assert_eq!(runs.load(Ordering::Relaxed), 0);

    // Unrelated approved work continues: the same change, the approved target.
    let other_root = journal_root();
    let ongoing = counter();
    let mut approved_run = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(&other_root, &[Capability::Egress], Some(approval(HOST))),
        GoodProvider {
            runs: ongoing.clone(),
        },
    )
    .expect("the approved target is still approved");
    assert!(matches!(
        approved_run.dispatch("as approved", true),
        DispatchReport::Completed { .. }
    ));
    assert_eq!(ongoing.load(Ordering::Relaxed), 1);
}

/// C08-X: the change was refused. Choosing another provider does not make the
/// same change executable.
#[test]
fn a_refused_change_cannot_be_run_by_choosing_another_provider() {
    let root = journal_root();
    let runs = counter();
    let mut ledger = ConsentLedger::new();
    ledger.record(
        ConsentKey {
            change: CHANGE.to_string(),
            revision: REVISION,
            target: HOST.to_string(),
        },
        ConsentState::Refused,
    );
    // A different provider, the same change — and a decision read for it.
    let mut other_provider = spec(Operation::ProviderDispatch);
    other_provider.provider = "another-provider";
    let record = ApprovalRecord::read(&ledger, CHANGE, REVISION, HOST).expect("a decision exists");
    assert_eq!(record.approver(), None, "a refusal names no approver");

    let denial = ProviderHost::bootstrap(
        Allowance::new(other_provider),
        trusted(&root, &[Capability::Egress], Some(&record)),
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("a refusal binds to the change, not to the provider");

    assert!(
        matches!(
            denial,
            HostDenial::PolicyDenied { .. }
                | HostDenial::AwaitingApproval { .. }
                | HostDenial::ApprovalUnusable { .. }
        ),
        "a refused change is not executable under any provider: {denial:?}"
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
}

/// C08-R: the decision is withdrawn immediately before execution. Zero sends.
#[test]
fn a_withdrawal_just_before_execution_sends_nothing() {
    let root = journal_root();
    let runs = counter();
    let mut host = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(&root, &[Capability::Egress], Some(approval(HOST))),
        GoodProvider { runs: runs.clone() },
    )
    .expect("approved at bootstrap");

    // The human withdraws. Nothing about the handle changes except that its
    // authority is gone — and that is enough.
    host.withdraw();
    let report = host.dispatch("after the withdrawal", true);

    assert!(
        matches!(report, DispatchReport::Refused { .. }),
        "{report:?}"
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
    assert_eq!(host.sends(), 0);
}

/// C08-R, the session side: zero creates.
#[test]
fn a_withdrawal_just_before_a_create_creates_nothing() {
    let root = journal_root();
    let (backend, creates, _, (lists, infos)) =
        sessions_counted(CreateAnswer::Created, vec![created_view()]);
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(&root, &[Capability::ProcessTool], Some(approval(COMMAND))),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("approved at bootstrap");

    host.withdraw();
    let report = host.create();

    assert!(matches!(report, CreateReport::Refused { .. }), "{report:?}");
    assert_eq!(creates.load(Ordering::Relaxed), 0);
    assert_eq!(lists.load(Ordering::Relaxed), 0);
    assert_eq!(infos.load(Ordering::Relaxed), 0);
}

/// C08-N: one approval is used as it stands, and a duplicate answer converges
/// on one decision rather than becoming a second approval.
#[test]
fn one_decision_is_used_as_it_stands_and_a_duplicate_answer_changes_nothing() {
    let root = journal_root();
    let runs = counter();
    let mut ledger = ledger_approving(HOST, REVISION, APPROVER);
    let once =
        ApprovalRecord::read_for(&ledger, CHANGE, REVISION, &act_for(HOST)).expect("a decision");
    // The same answer again — C08: 중복 응답은 한 결정에 수렴한다.
    ledger.record(
        ConsentKey {
            change: CHANGE.to_string(),
            revision: REVISION,
            target: HOST.to_string(),
        },
        ConsentState::Approved {
            approver: APPROVER.to_string(),
        },
    );
    let twice =
        ApprovalRecord::read_for(&ledger, CHANGE, REVISION, &act_for(HOST)).expect("a decision");
    assert_eq!(once, twice, "a repeated answer is the same decision");

    let mut host = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(&root, &[Capability::Egress], Some(&twice)),
        GoodProvider { runs: runs.clone() },
    )
    .expect("the recorded decision is used, and nobody is asked again");

    assert!(matches!(
        host.dispatch("as approved", true),
        DispatchReport::Completed { .. }
    ));
    assert_eq!(runs.load(Ordering::Relaxed), 1);
}

/// Note 2: a decision the asking worker took about itself is not a decision.
#[test]
fn a_self_issued_decision_is_refused() {
    let root = journal_root();
    let runs = counter();
    // The approver is this worker's own session id.
    let ledger = ledger_approving(HOST, REVISION, SID);
    let record =
        ApprovalRecord::read_for(&ledger, CHANGE, REVISION, &act_for(HOST)).expect("a decision");

    let denial = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(&root, &[Capability::Egress], Some(&record)),
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("the requester cannot approve itself");

    assert!(
        format!("{denial:?}").contains("approv"),
        "the refusal names the approval: {denial:?}"
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
}

/// Note 2: a decision about another target is not this run's decision, even
/// though it is a genuine recorded approval.
#[test]
fn a_decision_recorded_for_another_target_is_not_this_one() {
    let root = journal_root();
    let runs = counter();
    let record = approval(OTHER_HOST);

    let denial = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(&root, &[Capability::Egress], Some(record)),
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("approved for another host");

    assert!(format!("{denial:?}").contains("approv"), "{denial:?}");
    assert_eq!(runs.load(Ordering::Relaxed), 0);
}

/// Silence: the embedder read the ledger and found nothing.
#[test]
fn an_empty_ledger_yields_no_decision_at_all() {
    let empty = ConsentLedger::new();
    assert!(
        ApprovalRecord::read(&empty, CHANGE, REVISION, HOST).is_none(),
        "nothing recorded is not an approval"
    );

    let root = journal_root();
    let runs = counter();
    let denial = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(&root, &[Capability::Egress], None),
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("silence is not approval");

    assert!(
        matches!(denial, HostDenial::AwaitingApproval { .. }),
        "{denial:?}"
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
}

/// Note 4, the gate itself: same revision, different plan id. The decision is
/// usable, the engine allows, and the *run* refuses because the grant was
/// issued against plan 4 while the current board is plan 5 — the staleness gate
/// that could never fire while both came from one field.
#[test]
fn a_grant_against_an_older_plan_id_is_stale_at_dispatch() {
    let root = journal_root();
    let runs = counter();
    let mut host = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted_on_board(
            &root,
            &[Capability::Egress],
            Some(approval(HOST)),
            PlanBoard {
                plan: PLAN + 1,
                revision: REVISION,
            },
        ),
        GoodProvider { runs: runs.clone() },
    )
    .expect("the decision is for the current revision, so the handle is built");

    let report = host.dispatch("under a newer plan", true);

    assert_eq!(
        report,
        DispatchReport::Refused {
            reason: "permit_stale"
        },
        "a grant for plan {PLAN} is stale on plan {}",
        PLAN + 1
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
    assert_eq!(host.sends(), 0);
}

// =========================================================================
// D03 — input delivery and screen reading, through the trusted entry
// =========================================================================

/// A session handle over two synthetic terminals: the allowance's own session
/// and a near-miss id, both live, so every case can show which one was touched.
fn io_host(
    root: &std::path::Path,
    terminals: Vec<FakeTerminal>,
    submit_answer: Option<bool>,
    screen_answer: bool,
) -> (SessionHost<FakeSessions>, Terminals, Calls) {
    let (mut backend, _creates, _seen, _reads) =
        sessions_counted(CreateAnswer::Created, vec![created_view()]);
    let sessions: Terminals = std::sync::Arc::new(std::sync::Mutex::new(terminals));
    backend.sessions = sessions.clone();
    backend.submit_answer = submit_answer;
    backend.screen_answer = screen_answer;
    let max_lines = backend.max_lines_asked.clone();
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec_delivering(Operation::SessionCreate)),
        delivering(root),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable and approved");
    // Ownership comes from this handle's own create, as D02 requires: nothing
    // below is addressable without it.
    assert!(matches!(host.create(), CreateReport::Created { .. }));
    (host, sessions, max_lines)
}

/// The allowance's session plus one whose id merely starts the same way.
fn two_terminals() -> Vec<FakeTerminal> {
    vec![
        FakeTerminal::new(SESSION, GENERATION),
        FakeTerminal::new(&format!("{SESSION}-extra"), GENERATION),
    ]
}

fn terminal(sessions: &Terminals, id: &str) -> FakeTerminal {
    sessions
        .lock()
        .expect("lock")
        .iter()
        .find(|t| t.session_id == id)
        .cloned()
        .expect("terminal")
}

/// D03-N: a unique marker reaches exactly one target, and the screen fragment,
/// id and generation all agree. The other session is unchanged.
#[test]
fn a_marker_reaches_exactly_one_target_and_the_screen_agrees() {
    let root = journal_root();
    let (mut host, sessions, _) = io_host(&root, two_terminals(), Some(true), true);

    assert_eq!(host.deliver("echo marker-1"), IoReport::Done);
    // The durable `submit` gate exists now (out/host5-store.patch), so the
    // keystroke is journaled intent-first and actually sent.
    assert_eq!(host.submit(), IoReport::Done);
    assert_eq!(
        submit_stage(&root),
        "Ok(Completed)",
        "outcome last: a confirmed keystroke closes the gate"
    );
    let evidence = host
        .read_screen(20, "marker-1")
        .expect("the screen answered");

    assert!(evidence.seen, "the marker is on the screen");
    assert_eq!(
        evidence.matched_line.as_deref(),
        Some("echo marker-1"),
        "the smallest fragment that answers the question"
    );
    assert!(evidence.digest.starts_with("fnv1a64:"));
    assert!(evidence.lines_read <= 20);

    let mine = terminal(&sessions, SESSION);
    assert_eq!(mine.delivered, vec!["echo marker-1".to_string()]);
    assert_eq!(mine.submits, 1, "the keystroke went out exactly once");
    assert_eq!(mine.generation, GENERATION);

    let other = terminal(&sessions, &format!("{SESSION}-extra"));
    assert_eq!(other.delivered, Vec::<String>::new(), "untouched");
    assert_eq!(other.submits, 0);
}

/// D03-B: of two similar ids only the exact one is ever addressed, and a
/// delivery without a submit never causes a submission.
#[test]
fn a_delivery_addresses_only_the_exact_id_and_never_submits() {
    let root = journal_root();
    let (mut host, sessions, _) = io_host(&root, two_terminals(), Some(true), true);

    assert_eq!(host.deliver("ls -la"), IoReport::Done);

    let mine = terminal(&sessions, SESSION);
    assert_eq!(mine.delivered, vec!["ls -la".to_string()]);
    assert_eq!(
        mine.submits, 0,
        "no_enter does not press submit, and there is no argument that could"
    );
    let other = terminal(&sessions, &format!("{SESSION}-extra"));
    assert_eq!(other.delivered, Vec::<String>::new());
    assert_eq!(other.submits, 0);
}

/// D03-X: the id exists but at another generation. Nothing is sent.
#[test]
fn a_generation_mismatch_sends_nothing() {
    let root = journal_root();
    // The same name, the next generation: the session addressed is not there.
    let moved_on = vec![FakeTerminal::new(SESSION, GENERATION + 1)];
    let (mut host, sessions, _) = io_host(&root, moved_on, Some(true), true);

    let delivered = host.deliver("ls -la");
    let submitted = host.submit();

    assert!(
        matches!(
            delivered,
            IoReport::Unresolved { .. } | IoReport::Refused { .. }
        ),
        "{delivered:?}"
    );
    assert!(
        matches!(
            submitted,
            IoReport::Unresolved { .. } | IoReport::Refused { .. }
        ),
        "{submitted:?}"
    );
    let stale = terminal(&sessions, SESSION);
    assert_eq!(stale.delivered, Vec::<String>::new(), "nothing was written");
    assert_eq!(stale.submits, 0, "and nothing was submitted");
}

/// D03-X: an unreadable screen answers nothing and never repeats a submission.
#[test]
fn a_failed_read_never_repeats_a_submission() {
    let root = journal_root();
    let (mut host, sessions, _) = io_host(&root, two_terminals(), Some(true), false);

    assert_eq!(host.deliver("echo marker-1"), IoReport::Done);
    let before = terminal(&sessions, SESSION).submits;

    let answer = host.read_screen(20, "marker-1");

    assert_eq!(
        answer,
        Err(IoReport::Unresolved {
            reason: "screen_read"
        }),
        "a screen that was not observed is not an answer"
    );
    assert_eq!(
        terminal(&sessions, SESSION).submits,
        before,
        "and reading is not a reason to press submit"
    );
}

/// D03-R: the submission's answer is lost. The attempt is unknown, the next
/// entry reads evidence first, and nothing is sent again by itself.
#[test]
fn a_lost_submit_ack_leaves_the_attempt_unknown_and_sends_nothing_again() {
    let root = journal_root();
    // `None` = the keystroke went out and the acknowledgement never came back.
    let (mut host, sessions, _) = io_host(&root, two_terminals(), None, true);

    assert_eq!(host.deliver("echo marker-1"), IoReport::Done);

    let first = host.submit();

    assert_eq!(
        first,
        IoReport::Unresolved {
            reason: "submit_ack"
        },
        "the keystroke went out and the answer was lost"
    );
    assert_eq!(terminal(&sessions, SESSION).submits, 1, "sent exactly once");
    // Intent is on the disk and the outcome is not: the attempt is in an
    // unknown state, which is the only honest record of it (D03-R).
    assert_eq!(submit_stage(&root), "Ok(Pending)");

    // A second submission while the first is open is refused, not queued.
    let again = host.submit();
    assert_eq!(
        again,
        IoReport::Refused {
            reason: "submission_in_flight"
        },
        "a repeat is indistinguishable from the first having worked"
    );
    assert_eq!(
        terminal(&sessions, SESSION).submits,
        1,
        "and no second keystroke was sent"
    );
    assert_eq!(submit_stage(&root), "Ok(Pending)");

    // The next entry reads evidence before anything else, and reading sends
    // nothing.
    let evidence = host.read_screen(20, "done:");
    assert!(evidence.is_ok(), "{evidence:?}");
    assert_eq!(terminal(&sessions, SESSION).submits, 1);
    assert_eq!(submit_stage(&root), "Ok(Pending)");
}

/// The ceiling is the entry's, not the caller's.
#[test]
fn a_screen_read_is_capped_however_much_is_asked_for() {
    let root = journal_root();
    let (mut host, _sessions, max_lines) = io_host(&root, two_terminals(), Some(true), true);

    assert_eq!(host.deliver("echo marker-1"), IoReport::Done);
    let evidence = host
        .read_screen(u32::MAX, "marker-1")
        .expect("the screen answered");

    assert!(
        max_lines.load(Ordering::Relaxed) <= u64::from(MAX_SCREEN_LINES),
        "the backend was never asked for more than the ceiling: {}",
        max_lines.load(Ordering::Relaxed)
    );
    assert!(evidence.lines_read <= MAX_SCREEN_LINES);
}

/// The D03 verbs are admitted on exactly the authority a create needs: a
/// withdrawn decision stops all three, and nothing is sent or read.
#[test]
fn a_withdrawal_stops_every_d03_verb() {
    let root = journal_root();
    let (mut host, sessions, _) = io_host(&root, two_terminals(), Some(true), true);

    host.withdraw();

    assert_eq!(
        host.deliver("ls -la"),
        IoReport::Refused {
            reason: "not_enforceable"
        }
    );
    assert_eq!(
        host.submit(),
        IoReport::Refused {
            reason: "not_enforceable"
        }
    );
    assert_eq!(
        host.read_screen(10, "anything"),
        Err(IoReport::Refused {
            reason: "not_enforceable"
        })
    );
    let mine = terminal(&sessions, SESSION);
    assert_eq!(mine.delivered, Vec::<String>::new());
    assert_eq!(mine.submits, 0);
}

/// An echo is not completion: the delivered text cannot settle the submission
/// it was delivered by (M5 B1), and completion stays C09's judgement.
#[test]
fn the_delivered_echo_cannot_settle_the_submission() {
    let root = journal_root();
    let (mut host, _sessions, _) = io_host(&root, two_terminals(), Some(true), true);

    assert_eq!(host.deliver("echo marker-1"), IoReport::Done);

    // Seen on the screen — and still not evidence of a submission.
    let evidence = host.read_screen(20, "echo marker-1").expect("read");
    assert!(evidence.seen);

    let settled = host.settle_submission("echo marker-1", 20);
    assert!(
        matches!(settled, Err(IoReport::Refused { .. })),
        "the delivery alone explains this marker: {settled:?}"
    );
}

/// Nothing a screen said is written to the journal, and nothing beyond a digest
/// leaves in a diagnostic.
#[test]
fn no_screen_text_reaches_the_journal_or_a_diagnostic() {
    let root = journal_root();
    let (mut host, _sessions, _) = io_host(&root, two_terminals(), Some(true), true);
    let secret = "marker-1-AND-A-SECRET";

    assert_eq!(host.deliver(secret), IoReport::Done);
    let evidence = host.read_screen(20, secret).expect("read");
    assert!(evidence.seen);

    // Every byte of every journal record for this attempt.
    let mut journal_bytes = String::new();
    for entry in std::fs::read_dir(&root).expect("journal root") {
        let path = entry.expect("entry").path();
        if path.is_file() {
            journal_bytes.push_str(&path.to_string_lossy());
            journal_bytes.push_str(&std::fs::read_to_string(&path).unwrap_or_default());
        }
    }
    assert!(
        !journal_bytes.contains(secret),
        "no screen text in the journal"
    );
    assert!(
        !format!("{host:?}").contains(secret),
        "and none in the handle's diagnostic"
    );
    assert!(
        !evidence.digest.contains(secret),
        "the digest carries no screen text"
    );
}

// =========================================================================
// Host4Review (a) fix 1 — self-approval is not defeated by spacing or case
// =========================================================================

/// The decision, recorded with an arbitrary approver string. Used to try the
/// same self-approval in the shapes a byte-exact comparison lets through.
fn approval_by(target: &str, approver: &str) -> &'static ApprovalRecord {
    let ledger = ledger_approving(target, REVISION, approver);
    Box::leak(Box::new(
        ApprovalRecord::read_for(&ledger, CHANGE, REVISION, &act_for(target)).expect("a decision"),
    ))
}

#[test]
fn a_padded_self_approval_is_still_self_issued() {
    let root = journal_root();
    let runs = counter();
    let padded = format!(" {SID} ");

    let denial = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(
            &root,
            &[Capability::Egress],
            Some(approval_by(HOST, &padded)),
        ),
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("whitespace does not make the requester somebody else");

    assert_eq!(
        denial,
        HostDenial::ApprovalUnusable {
            reason: "approval_self_issued"
        },
        "{denial:?}"
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
}

#[test]
fn an_upper_cased_self_approval_is_still_self_issued() {
    let root = journal_root();
    let runs = counter();
    let shouted = SID.to_uppercase();

    let denial = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(
            &root,
            &[Capability::Egress],
            Some(approval_by(HOST, &shouted)),
        ),
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("letter case does not make the requester somebody else");

    assert_eq!(
        denial,
        HostDenial::ApprovalUnusable {
            reason: "approval_self_issued"
        },
        "{denial:?}"
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
}

#[test]
fn the_role_is_covered_by_the_same_rule() {
    let root = journal_root();
    let runs = counter();
    let shouted_role = format!("  {}  ", ROLE.to_uppercase());

    let denial = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(
            &root,
            &[Capability::Egress],
            Some(approval_by(HOST, &shouted_role)),
        ),
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("the role is the requester too");

    assert_eq!(
        denial,
        HostDenial::ApprovalUnusable {
            reason: "approval_self_issued"
        },
        "{denial:?}"
    );
    assert_eq!(runs.load(Ordering::Relaxed), 0);
}

#[test]
fn an_approver_that_is_only_whitespace_is_a_blank_identity() {
    let root = journal_root();
    let runs = counter();

    let denial = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        trusted(
            &root,
            &[Capability::Egress],
            Some(approval_by(HOST, " \t ")),
        ),
        GoodProvider { runs: runs.clone() },
    )
    .expect_err("nobody is named by spaces");

    assert_eq!(denial, HostDenial::BlankIdentity { field: "approver" });
    assert_eq!(runs.load(Ordering::Relaxed), 0);
}

/// The settled submission stays settled, and the gates do not settle each
/// other: a create record is not a submission record, and neither is a
/// provider one.
#[test]
fn a_settled_submission_is_not_reopened_by_anything_else() {
    let root = journal_root();
    let (mut host, sessions, _) = io_host(&root, two_terminals(), Some(true), true);

    assert_eq!(host.deliver("echo marker-1"), IoReport::Done);
    assert_eq!(host.submit(), IoReport::Done);
    assert_eq!(submit_stage(&root), "Ok(Completed)");
    // The create gate was closed by `create()` in the fixture, independently.
    assert_eq!(create_stage(&root), "Ok(Completed)");

    // A later entry cannot submit again: the gate is closed, so there is no
    // second keystroke to be had.
    assert_eq!(
        host.submit(),
        IoReport::Refused {
            reason: "submission_in_flight"
        }
    );
    assert_eq!(terminal(&sessions, SESSION).submits, 1);

    // Settling asks for an open submission; a closed one is not reopened by
    // asking, and `marker` being real changes nothing about that.
    let settled = host.settle_submission("done: marker-1", 20);
    assert!(
        matches!(settled, Err(IoReport::Refused { .. })),
        "a completed gate is not reopened: {settled:?}"
    );

    // And a reconcile of the *create* leaves the submission exactly as it was.
    let _ = host.reconcile();
    assert_eq!(submit_stage(&root), "Ok(Completed)");
    assert_eq!(terminal(&sessions, SESSION).submits, 1);
}

/// Settling a create never settles a submission: a lost submit ack stays
/// pending across a create reconcile.
#[test]
fn settling_a_create_never_settles_a_submission() {
    let root = journal_root();
    let (mut host, sessions, _) = io_host(&root, two_terminals(), None, true);

    assert_eq!(host.deliver("echo marker-1"), IoReport::Done);
    assert_eq!(
        host.submit(),
        IoReport::Unresolved {
            reason: "submit_ack"
        }
    );
    assert_eq!(submit_stage(&root), "Ok(Pending)");

    // The create path is settled independently — it was already Completed, and
    // reconciling it touches nothing of the submission's.
    let _ = host.reconcile();

    assert_eq!(
        submit_stage(&root),
        "Ok(Pending)",
        "the submission is still open, on its own record"
    );
    assert_eq!(terminal(&sessions, SESSION).submits, 1, "nothing re-sent");
}

// =========================================================================
// D04 — detach and stop through the trusted entry
// =========================================================================

/// A session that is not this attempt's and is never a target: the shared
/// service the controller itself depends on.
const SERVICE: &str = "telepty-shared";
/// A neighbour session of this same attempt, used to prove a stop is exact.
const NEIGHBOUR: &str = "s-neighbour";

fn view(id: &str, generation: u64, mine: bool, protected: bool) -> SessionView {
    SessionView {
        machine: MACHINE.into(),
        session_id: id.into(),
        generation,
        created_for: mine.then(|| (TASK.into(), ATTEMPT.into())),
        protected,
        ready: Some(true),
    }
}

/// The D04 fixture: the allowance's own session, a neighbour and the shared
/// service, all alive, with the destructive and nondeleting paths counted
/// separately.
struct D04 {
    host: SessionHost<FakeSessions>,
    sessions: Terminals,
    detaches: Calls,
    stops: Calls,
    /// What the server would answer now. Shared, so a case can change the
    /// world between two calls on the same handle.
    listing: Listing,
}

fn d04_host(
    root: &std::path::Path,
    listing: Vec<SessionView>,
    stop_answer: Option<bool>,
    after_lost_stop: Option<Vec<SessionView>>,
) -> D04 {
    d04_host_decided(
        root,
        listing,
        stop_answer,
        after_lost_stop,
        Some(wind_down_approval(APPROVER)),
        Some(delivery_approval(APPROVER)),
    )
}

/// The same handle with the two act-named decisions chosen by the case: the
/// wind-down act and the delivery act are answered independently, which is
/// exactly what pol6 says of them.
fn d04_host_decided(
    root: &std::path::Path,
    listing: Vec<SessionView>,
    stop_answer: Option<bool>,
    after_lost_stop: Option<Vec<SessionView>>,
    wind_down: Option<&'static ApprovalRecord>,
    delivery: Option<&'static ApprovalRecord>,
) -> D04 {
    // `None`: the backend supplies no creation identity, so pol10 records no
    // witness. Every pre-pol10 case here keeps that, unchanged.
    d04_host_full(
        root,
        listing,
        stop_answer,
        after_lost_stop,
        wind_down,
        delivery,
        None,
    )
}

/// The same, with the creation identity the backend reports. `Some` is a
/// backend that witnesses its own creations, which is what lets a stop stand on
/// leg 1 after the scope's enforceable evidence has lapsed (pol10).
#[allow(clippy::too_many_arguments)]
fn d04_host_full(
    root: &std::path::Path,
    listing: Vec<SessionView>,
    stop_answer: Option<bool>,
    after_lost_stop: Option<Vec<SessionView>>,
    wind_down: Option<&'static ApprovalRecord>,
    delivery: Option<&'static ApprovalRecord>,
    born: Option<&str>,
) -> D04 {
    let (mut backend, _creates, _seen, _reads) = sessions_counted(CreateAnswer::Created, listing);
    backend.creation_identity = born.map(str::to_string);
    // `born: None` means "this backend declares nothing about its creations".
    backend.mints_creation_identity = born.is_some();
    let sessions: Terminals = std::sync::Arc::new(std::sync::Mutex::new(vec![
        FakeTerminal::new(SESSION, GENERATION),
        FakeTerminal::new(NEIGHBOUR, GENERATION),
        FakeTerminal::new(SERVICE, 1),
    ]));
    backend.sessions = sessions.clone();
    backend.stop_answer = stop_answer;
    backend.after_lost_stop = after_lost_stop;
    let (detaches, stops) = (backend.detaches.clone(), backend.stops.clone());
    let listing = backend.listing.clone();
    let boot = TrustedBootstrap {
        wind_down_decision: wind_down,
        delivery_decision: delivery,
        ..winding_down(root)
    };
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec_winding_down(Operation::SessionCreate)),
        boot,
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable and approved");
    // Ownership comes from this handle's own create. Nothing below is
    // addressable without it (D04 depends on the D02 receipt).
    assert!(matches!(host.create(), CreateReport::Created { .. }));
    D04 {
        host,
        sessions,
        detaches,
        stops,
        listing,
    }
}

fn alive(sessions: &Terminals, id: &str) -> bool {
    sessions
        .lock()
        .expect("lock")
        .iter()
        .any(|t| t.session_id == id)
}

/// The listing as the fixture starts: this attempt's session, a neighbour of
/// the same attempt, and the protected shared service.
fn d04_listing() -> Vec<SessionView> {
    vec![
        created_view(),
        view(NEIGHBOUR, GENERATION, true, false),
        view(SERVICE, 1, false, true),
    ]
}

/// D04-CH: what a viewer detach claims, and whether the process survives it —
/// recorded separately, because they are different questions.
#[test]
fn d04_ch_a_viewer_detach_claims_done_and_deletes_nothing() {
    let root = journal_root();
    let mut f = d04_host(&root, d04_listing(), Some(true), None);

    let claim = f.host.detach();

    // (1) what the detach claims
    assert_eq!(claim, IoReport::Done, "the viewer path answered");
    // (2) whether the session survived it — the separate record
    assert_eq!(f.detaches.load(Ordering::Relaxed), 1);
    assert_eq!(
        f.stops.load(Ordering::Relaxed),
        0,
        "a detach never reaches the destructive path"
    );
    assert!(alive(&f.sessions, SESSION), "the session is still there");
    assert!(alive(&f.sessions, NEIGHBOUR));
    assert!(alive(&f.sessions, SERVICE));
    // Ownership survived, so the session is still addressable afterwards.
    assert!(
        f.host.read_screen(5, "nothing").is_ok(),
        "a detached session is still this attempt's to read"
    );
}

/// A detach that the backend refuses is not escalated: there is no fallback
/// from "I could not stop watching" to "then end it".
#[test]
fn d04_ch_a_refused_detach_is_never_retried_as_a_stop() {
    let root = journal_root();
    let mut f = d04_host(&root, d04_listing(), Some(true), None);
    {
        // The viewer path answers "not yours" from here on.
        f.sessions
            .lock()
            .expect("lock")
            .retain(|t| t.session_id != SESSION);
    }

    let claim = f.host.detach();

    assert_eq!(
        claim,
        IoReport::Refused {
            reason: "not_owned"
        }
    );
    assert_eq!(f.detaches.load(Ordering::Relaxed), 1);
    assert_eq!(f.stops.load(Ordering::Relaxed), 0, "no stop was sent");
}

/// D04-N: a stop removes exactly the id this attempt created. The neighbour
/// session and the shared service are still running afterwards.
#[test]
fn d04_n_a_stop_removes_exactly_this_attempts_session() {
    let root = journal_root();
    let mut f = d04_host(&root, d04_listing(), Some(true), None);

    let report = f.host.stop();

    assert_eq!(report, IoReport::Done);
    assert_eq!(f.stops.load(Ordering::Relaxed), 1, "effect exactly once");
    assert_eq!(f.detaches.load(Ordering::Relaxed), 0, "not a detach");
    assert!(!alive(&f.sessions, SESSION), "exactly that id is gone");
    assert!(alive(&f.sessions, NEIGHBOUR), "the neighbour stays alive");
    assert!(
        alive(&f.sessions, SERVICE),
        "the shared service stays alive"
    );
}

/// Once the stop is sent there is nothing to cancel: a second stop has no gate
/// to take, and the answer is "confirm the first one".
#[test]
fn d04_n_a_second_stop_in_one_attempt_is_refused_not_queued() {
    let root = journal_root();
    let mut f = d04_host(&root, d04_listing(), Some(true), None);
    assert_eq!(f.host.stop(), IoReport::Done);

    let second = f.host.stop();

    assert_eq!(
        second,
        IoReport::Refused {
            reason: "stop_in_flight"
        },
        "one journaled stop per attempt"
    );
    assert_eq!(f.stops.load(Ordering::Relaxed), 1, "nothing re-sent");
}

/// D04-B: a session that is simply gone is **not** confirmed as stopped. With
/// no stop receipt of this attempt's, absence is just absence.
#[test]
fn d04_b_absence_alone_never_confirms_a_stop() {
    let root = journal_root();
    // The session is no longer listed, and no stop was ever sent from here.
    let mut f = d04_host(&root, vec![view(SERVICE, 1, false, true)], Some(true), None);

    let settled = f.host.confirm_stop();

    assert_eq!(
        settled,
        Err(IoReport::Refused {
            reason: "not_owned"
        }),
        "no earlier stop of this attempt's, so nothing to confirm"
    );
    assert_eq!(f.stops.load(Ordering::Relaxed), 0, "no stop was sent");
}

/// D04-B/R: a stop whose answer was lost is confirmed against its own receipt —
/// and confirming sends no second stop.
#[test]
fn d04_b_a_lost_stop_is_confirmed_against_its_own_receipt() {
    let root = journal_root();
    // The stop's answer is lost; the session is gone from the listing after it.
    let mut f = d04_host(
        &root,
        d04_listing(),
        None,
        Some(vec![
            view(NEIGHBOUR, GENERATION, true, false),
            view(SERVICE, 1, false, true),
        ]),
    );
    assert_eq!(
        f.host.stop(),
        IoReport::Unresolved { reason: "stop_ack" },
        "a lost answer is unresolved, never done and never nothing"
    );

    let settled = f.host.confirm_stop();

    assert_eq!(settled, Ok(true), "the receipt matches and the id is gone");
    assert_eq!(
        f.stops.load(Ordering::Relaxed),
        1,
        "confirmation reads; it does not stop again"
    );
    assert!(alive(&f.sessions, NEIGHBOUR));
    assert!(alive(&f.sessions, SERVICE));
}

/// D04-R: the id was re-used by a new session while the old stop was open. The
/// old stop is reconciled as its own record and the new session is untouched.
#[test]
fn d04_r_a_reused_id_is_never_touched_by_the_earlier_stop() {
    let root = journal_root();
    // After the lost answer the same id is listed again — at a new generation,
    // which is a different session wearing the old name.
    let mut f = d04_host(
        &root,
        d04_listing(),
        None,
        Some(vec![
            view(SESSION, GENERATION + 1, false, false),
            view(SERVICE, 1, false, true),
        ]),
    );
    assert_eq!(f.host.stop(), IoReport::Unresolved { reason: "stop_ack" });
    f.sessions
        .lock()
        .expect("lock")
        .push(FakeTerminal::new(SESSION, GENERATION + 1));

    let settled = f.host.confirm_stop();

    assert_eq!(
        settled,
        Ok(true),
        "the old target, generation included, is gone"
    );
    assert_eq!(f.stops.load(Ordering::Relaxed), 1, "no second stop");
    assert!(
        f.sessions
            .lock()
            .expect("lock")
            .iter()
            .any(|t| t.session_id == SESSION && t.generation == GENERATION + 1),
        "the new session wearing the old id is left entirely alone"
    );
}

/// D04-X: the session now at this id belongs to another attempt. Ownership
/// evidence from before does not survive a re-create, and there is no general
/// stop to fall back on.
#[test]
fn d04_x_a_session_held_for_another_owner_yields_zero_stop_calls() {
    let root = journal_root();
    let mut f = d04_host(
        &root,
        vec![
            view(SESSION, GENERATION, false, false),
            view(SERVICE, 1, false, true),
        ],
        Some(true),
        None,
    );

    let report = f.host.stop();

    assert!(
        matches!(report, IoReport::Refused { .. }),
        "another owner is refused, not stopped: {report:?}"
    );
    assert_eq!(f.stops.load(Ordering::Relaxed), 0);
    assert!(alive(&f.sessions, SESSION), "nothing was ended");
}

/// D04-X: the same id at a different generation is a different session, and is
/// not addressable from this handle at all.
#[test]
fn d04_x_a_different_generation_yields_zero_stop_calls() {
    let root = journal_root();
    let mut f = d04_host(
        &root,
        vec![
            view(SESSION, GENERATION + 1, true, false),
            view(SERVICE, 1, false, true),
        ],
        Some(true),
        None,
    );

    let report = f.host.stop();

    assert_eq!(
        report,
        IoReport::Refused {
            reason: "identity_unconfirmed"
        },
        "a re-query that does not find this exact target confirms nothing"
    );
    assert_eq!(f.stops.load(Ordering::Relaxed), 0);
}

/// The controller, an ancestor and a user's own shell all arrive as
/// `protected`. Such a session is refused on sight — ownership evidence does
/// not help, and the refusal happens before anything is sent.
#[test]
fn d04_x_a_protected_session_is_never_a_target_even_with_a_receipt() {
    let root = journal_root();
    let mut f = d04_host(
        &root,
        vec![
            view(SESSION, GENERATION, true, true),
            view(SERVICE, 1, false, true),
        ],
        Some(true),
        None,
    );

    let report = f.host.stop();

    assert_eq!(
        report,
        IoReport::Refused {
            reason: "protected_session"
        }
    );
    assert_eq!(f.stops.load(Ordering::Relaxed), 0);
    assert!(alive(&f.sessions, SESSION));
}

/// A stop is its own record: settling a submission never settles it, and the
/// stop gate never settles the submission's.
#[test]
fn d04_a_submission_and_a_stop_settle_on_separate_records() {
    let root = journal_root();
    let mut f = d04_host(&root, d04_listing(), Some(true), None);
    assert_eq!(f.host.deliver("work"), IoReport::Done);
    assert_eq!(f.host.submit(), IoReport::Done);

    // The submission is settled; the stop gate is untouched, so a confirm has
    // nothing of its own to settle.
    assert_eq!(
        f.host.confirm_stop(),
        Err(IoReport::Refused {
            reason: "not_owned"
        }),
        "a completed submission is not a completed stop"
    );
    assert_eq!(f.stops.load(Ordering::Relaxed), 0);

    // Nor did the confirm settle the submission's own record: a second submit
    // still meets the first one's open record.
    assert_eq!(
        f.host.submit(),
        IoReport::Refused {
            reason: "submission_in_flight"
        },
        "the stop gate did not reopen the submission's record"
    );

    // And the stop still has its own gate to take afterwards.
    assert_eq!(f.host.stop(), IoReport::Done);
    assert_eq!(f.stops.load(Ordering::Relaxed), 1);

    // **Host16 (c) supersedes the reason here, not the fact.** This assertion
    // read `submission_in_flight` after the stop; typing is now asked of the
    // C06 kernel first, and the kernel answers about a session this entry
    // watched end. That answer is the more accurate one — there is nothing
    // left to submit into — and the record separation this case exists for is
    // pinned above, while the link was still live.
    //
    // **The reason is the most specific one the caller's own observations
    // entail.** A completed stop clears this entry's creation receipt for the
    // target (`session_client.rs:2010`), so the store can no longer *show*
    // ownership of a session the entry ended — true of the store, and a false
    // explanation of this refusal, because the caller is the one who stopped
    // it. What the caller observed is a stop requested and confirmed, so the
    // answer is that the session has ended, which is what this case's own
    // message says. Nothing is typed either way and no verb that was refused
    // became allowed; a caller claiming a live link it does not own is still
    // told the session is not its own.
    assert_eq!(
        f.host.submit(),
        IoReport::Refused {
            reason: "already_ended"
        },
        "and nothing may be typed into a session this entry saw end"
    );
}

// =========================================================================
// Part 1 — a blank approver is refused before anything is opened (QA w5b9)
// =========================================================================

/// A journal root that cannot be opened: its parent is a regular file, so
/// `Journal::open` fails. Any answer other than `BlankIdentity` proves the
/// journal was reached first.
fn unopenable_root() -> std::path::PathBuf {
    let dir = journal_root();
    let blocker = dir.join("a-file");
    std::fs::write(&blocker, b"not a directory").expect("blocker file");
    blocker.join("journal")
}

#[test]
fn w5b9_a_blank_approver_is_refused_before_the_journal_or_the_probe() {
    let root = unopenable_root();
    let (boot, probes) = trusted_counted(
        &root,
        &[Capability::ProcessTool],
        Some(blank_approval(COMMAND)),
    );

    let denial = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        boot,
        &enabling_report(),
        Consumer::Orchestrator,
        sessions(CreateAnswer::Created, vec![created_view()]).0,
    )
    .expect_err("a blank approver is nobody");

    assert_eq!(
        denial,
        HostDenial::BlankIdentity { field: "approver" },
        "the field is named, and named before the journal is opened"
    );
    assert_eq!(probes.load(Ordering::Relaxed), 0, "nothing was probed");
    assert!(
        !root.exists(),
        "and nothing was opened or created at the journal root"
    );
}

#[test]
fn w5b9_a_blank_approver_is_refused_before_the_journal_on_the_provider_entry_too() {
    let root = unopenable_root();
    let (boot, probes) = trusted_counted(&root, &[Capability::Egress], Some(blank_approval(HOST)));

    let denial = ProviderHost::bootstrap(
        Allowance::new(spec(Operation::ProviderDispatch)),
        boot,
        GoodProvider { runs: counter() },
    )
    .expect_err("a blank approver is nobody");

    assert_eq!(denial, HostDenial::BlankIdentity { field: "approver" });
    assert_eq!(probes.load(Ordering::Relaxed), 0, "nothing was probed");
    assert!(!root.exists());
}

// =========================================================================
// Part 3 — one self-approval rule for both layers (Host5bReview)
// =========================================================================

/// The session id with its `k` replaced by U+212A KELVIN SIGN. Unicode case
/// folding collapses it onto `k`; ASCII folding does not.
fn kelvin_sid() -> String {
    SID.replace('k', "\u{212A}")
}

/// The host's self-approval rule is the policy's rule, so the two layers cannot
/// disagree about who is the same actor.
///
/// An approver that collides with this worker's id only under *Unicode* folding
/// is a different actor under the shared ASCII-only rule, and the engine — the
/// layer that owns `SelfApproval` — treats it as one. The host used to refuse
/// it alone, which was fail-closed but refused a legitimately distinct
/// approver and answered with a different code than the engine would.
#[test]
fn an_approver_colliding_only_under_unicode_folding_is_a_different_actor() {
    let root = journal_root();
    let kelvin = kelvin_sid();
    assert_ne!(kelvin, SID, "the fixture is not the same string");

    let host = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(
            &root,
            &[Capability::ProcessTool],
            Some(approval_by(COMMAND, &kelvin)),
        ),
        &enabling_report(),
        Consumer::Orchestrator,
        sessions(CreateAnswer::Created, vec![created_view()]).0,
    );

    assert!(
        host.is_ok(),
        "the shared rule folds ASCII only: {:?}",
        host.err()
    );
}

/// And the rule still refuses what the policy refuses: ASCII case and padding
/// around this worker's own id or role are the same actor.
#[test]
fn ascii_case_and_padding_around_the_self_are_still_the_same_actor() {
    let root = journal_root();
    for who in [
        format!("  {SID} "),
        SID.to_uppercase(),
        ROLE.to_uppercase(),
        format!("\t{ROLE}\n"),
    ] {
        let denial = SessionHost::bootstrap(
            Allowance::new(spec(Operation::SessionCreate)),
            trusted(
                &root,
                &[Capability::ProcessTool],
                Some(approval_by(COMMAND, &who)),
            ),
            &enabling_report(),
            Consumer::Orchestrator,
            sessions(CreateAnswer::Created, vec![created_view()]).0,
        )
        .expect_err("the requester cannot approve its own scope");
        assert_eq!(
            denial,
            HostDenial::ApprovalUnusable {
                reason: "approval_self_issued"
            },
            "{who:?} is this worker"
        );
    }
}

// =========================================================================
// Part 2 — delivering input is its own act (Host5Review fix 1)
// =========================================================================

/// A handle whose approval names the **spawn target only**: it may create the
/// session, and that is all it may do.
fn spawn_only_host(root: &std::path::Path) -> (SessionHost<FakeSessions>, Terminals) {
    let (mut backend, _creates, _seen, _reads) =
        sessions_counted(CreateAnswer::Created, vec![created_view()]);
    let sessions: Terminals = std::sync::Arc::new(std::sync::Mutex::new(two_terminals()));
    backend.sessions = sessions.clone();
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(root, &[Capability::ProcessTool], Some(approval(COMMAND))),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("starting the tool is approved");
    assert!(
        matches!(host.create(), CreateReport::Created { .. }),
        "the create is exactly what this approval buys"
    );
    (host, sessions)
}

/// An approval that names the spawn target only buys starting the tool. It is
/// not authority to type into the session afterwards: that is a second act,
/// with its own capability and its own decision (C08, pol4).
#[test]
fn an_approval_for_the_spawn_target_alone_delivers_nothing() {
    let root = journal_root();
    let (mut host, sessions) = spawn_only_host(&root);

    let delivered = host.deliver("rm -rf /");

    assert_eq!(
        delivered,
        IoReport::Refused {
            reason: "scope_lost"
        },
        "starting a tool is not permission to type into it"
    );
    assert!(
        terminal(&sessions, SESSION).delivered.is_empty(),
        "and nothing reached the session"
    );
    assert_eq!(terminal(&sessions, SESSION).submits, 0);
}

/// Every D03 verb, not just the first one: a spawn-only approval buys the
/// create and nothing that happens inside the session afterwards.
#[test]
fn a_spawn_only_approval_is_refused_every_d03_verb() {
    let root = journal_root();
    let (mut host, sessions) = spawn_only_host(&root);
    let refused = IoReport::Refused {
        reason: "scope_lost",
    };

    assert_eq!(host.deliver("text"), refused.clone(), "deliver");
    assert_eq!(host.submit(), refused.clone(), "submit");
    assert_eq!(
        host.read_screen(5, "marker"),
        Err(refused.clone()),
        "read_screen"
    );
    assert_eq!(
        host.settle_submission("marker", 5),
        Err(refused),
        "settle_submission"
    );
    let t = terminal(&sessions, SESSION);
    assert!(t.delivered.is_empty(), "nothing was typed");
    assert_eq!(t.submits, 0, "nothing was submitted");
}

/// An approval that names both targets under one change may do both.
#[test]
fn an_approval_naming_both_targets_may_create_and_deliver() {
    let root = journal_root();
    let (mut host, sessions, _max) = io_host(&root, two_terminals(), Some(true), true);

    assert_eq!(host.deliver("work"), IoReport::Done);
    assert_eq!(host.submit(), IoReport::Done);

    assert_eq!(terminal(&sessions, SESSION).delivered, vec!["work"]);
    assert_eq!(terminal(&sessions, SESSION).submits, 1);
}

/// Refusing delivery alone leaves creation exactly as it was: the handle still
/// bootstraps, the session is still created, and only typing is refused.
#[test]
fn refusing_delivery_alone_leaves_creation_as_it_was() {
    let root = journal_root();
    let mut ledger = ConsentLedger::new();
    ledger.record(
        ConsentKey {
            change: CHANGE.to_string(),
            revision: REVISION,
            target: delivery_target(),
        },
        ConsentState::Refused,
    );
    // Read for the delivery act (pol7). A refusal recorded act-blind still
    // blocks the whole change — `blocking_state` outranks the act map — so this
    // is read for its own act to show the refusal as a refusal rather than as
    // a record for the wrong act.
    let refusal = Box::leak(Box::new(
        ApprovalRecord::read_delivery(&ledger, CHANGE, REVISION, COMMAND)
            .expect("a decision exists"),
    ));
    let (mut backend, creates, _seen, _reads) =
        sessions_counted(CreateAnswer::Created, vec![created_view()]);
    let sessions: Terminals = std::sync::Arc::new(std::sync::Mutex::new(two_terminals()));
    backend.sessions = sessions.clone();
    let mut t = trusted_counted(
        &root,
        &[Capability::ProcessTool, Capability::ProcessInput],
        Some(approval(COMMAND)),
    )
    .0;
    t.delivery_decision = Some(refusal);

    let mut host = SessionHost::bootstrap(
        Allowance::new(spec_delivering(Operation::SessionCreate)),
        t,
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("a refused delivery does not deny the handle");

    assert!(matches!(host.create(), CreateReport::Created { .. }));
    assert_eq!(creates.load(Ordering::Relaxed), 1, "creation is unaffected");
    assert_eq!(
        host.deliver("text"),
        IoReport::Refused {
            reason: "scope_lost"
        },
        "and delivery alone is refused"
    );
    assert!(terminal(&sessions, SESSION).delivered.is_empty());
}

/// The D04 authority decision, tested: **cleanup survives the loss of work
/// authority.** An attempt whose approval has been withdrawn may no longer
/// type into its session, and must still be able to stop the session it
/// created — otherwise pulling authority leaves the session orphaned.
#[test]
fn a_withdrawn_approval_still_lets_an_attempt_stop_its_own_session() {
    let root = journal_root();
    // **pol10, and this test measured the change.** With no witness it now
    // answers `Refused { wind_down_unwitnessed }`, because after a withdrawal
    // leg 1 rests on a record alone and the witness is the only thing that
    // would notice a re-issued id *and* generation. The capability itself is
    // not lost — it is conditioned on having observed the creation — so the
    // backend here reports a creation identity, the entry derives the witness
    // from it, and cleanup survives as the D04 decision requires. The
    // unwitnessed half is pinned separately, below.
    let mut f = d04_host_full(
        &root,
        d04_listing(),
        Some(true),
        None,
        Some(wind_down_approval(APPROVER)),
        Some(delivery_approval(APPROVER)),
        Some("birth-1"),
    );

    f.host.withdraw();

    assert_eq!(
        f.host.deliver("more work"),
        IoReport::Refused {
            reason: "scope_lost"
        },
        "no more work: the scope is gone"
    );
    assert_eq!(
        f.host.detach(),
        IoReport::Done,
        "but a viewer may still let go"
    );
    assert_eq!(
        f.host.stop(),
        IoReport::Done,
        "and the attempt may still clean up what it owns"
    );
    // Positive route 1 of the stop rule: the scope was withdrawn. All three
    // legs still hold — the engine's record of this session survives
    // `withdraw`, ownership is observed, the session answers now — so the stop
    // proceeds. See `SessionHost::wind_down_permit` for the rule.
    assert_eq!(f.stops.load(Ordering::Relaxed), 1);
    assert!(!alive(&f.sessions, SESSION));
    assert!(alive(&f.sessions, NEIGHBOUR), "and nothing else");
    assert!(alive(&f.sessions, SERVICE));
}

/// The other half of the same decision. A wind-down *does* take a permit — it
/// has since pol6 — but a withdrawal is not what refuses it, so ownership is
/// still what bounds the act: a session this attempt did not create stays
/// unreachable after a withdrawal exactly as it was before.
#[test]
fn a_withdrawn_approval_never_widens_a_stop_to_a_session_it_does_not_own() {
    let root = journal_root();
    let mut f = d04_host(
        &root,
        vec![
            view(SESSION, GENERATION, false, false),
            view(SERVICE, 1, false, true),
        ],
        Some(true),
        None,
    );

    f.host.withdraw();
    let report = f.host.stop();

    assert!(
        matches!(report, IoReport::Refused { .. }),
        "another owner's session is not cleanup: {report:?}"
    );
    assert_eq!(f.stops.load(Ordering::Relaxed), 0);
    assert!(alive(&f.sessions, SESSION));
}

// =========================================================================
// Part 1 — consent keys name the act (pol5)
// =========================================================================

/// A spawn approval recorded at a target that merely *spells* the delivery
/// target is a `ProcessTool` decision. It does not answer a delivery.
///
/// The target string is caller-chosen, so it cannot be what keeps the two acts
/// apart; the capability in the key is. Through the entry the attempt to use
/// one as the other is refused before anything is probed, and the session is
/// never delivered into.
#[test]
fn a_spawn_approval_at_the_delivery_target_string_does_not_answer_a_delivery() {
    let root = journal_root();
    let (backend, creates, _seen) = sessions(CreateAnswer::Created, vec![created_view()]);
    let mut t = trusted_counted(
        &root,
        &[Capability::ProcessTool, Capability::ProcessInput],
        Some(approval(COMMAND)),
    )
    .0;
    // Recorded the act-blind way, at the delivery target's exact spelling.
    t.delivery_decision = Some(approval(&delivery_target()));

    let denial = SessionHost::bootstrap(
        Allowance::new(spec_delivering(Operation::SessionCreate)),
        t,
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("a spawn-shaped decision does not deny the handle")
    .deliver("text");

    assert_eq!(
        denial,
        IoReport::Refused {
            reason: "scope_lost"
        },
        "the target string spells delivery; the decision is still about spawning"
    );
    assert_eq!(
        creates.load(Ordering::Relaxed),
        0,
        "and nothing was created"
    );
}

/// And the reverse: a delivery decision is not the create's approval. Read
/// act-aware, it answers `Deliver` and nothing else, so offering it where the
/// spawn decision belongs is refused as being about another act.
#[test]
fn a_delivery_decision_does_not_answer_the_create() {
    let root = journal_root();
    let (backend, creates, _seen) = sessions(CreateAnswer::Created, vec![created_view()]);

    let denial = SessionHost::bootstrap(
        Allowance::new(spec(Operation::SessionCreate)),
        trusted(
            &root,
            &[Capability::ProcessTool, Capability::ProcessInput],
            Some(delivery_approval(APPROVER)),
        ),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect_err("typing into a session is not permission to start one");

    assert_eq!(
        denial,
        HostDenial::ApprovalUnusable {
            reason: "approval_for_another_act"
        }
    );
    assert_eq!(creates.load(Ordering::Relaxed), 0);
}

// =========================================================================
// Part 2 — a pre-send refusal must not burn the attempt's stop gate
// =========================================================================

/// A stop refused **before anything was sent** leaves no stop row, so the
/// attempt can still stop its session once the cause is gone (Wave8Review (a)
/// fix 1).
///
/// The gate exists to make a *sent* stop un-repeatable. A refusal that sent
/// nothing is not a sent stop, and recording it as "maybe sent" burns the
/// attempt's only stop and leaves the session unstoppable through the entry
/// forever: `stop` answers `stop_in_flight` and `confirm_stop` answers
/// `not_owned`, neither of which can ever change.
#[test]
fn a_stop_refused_before_sending_leaves_the_gate_free() {
    let root = journal_root();
    // Protected on the first look: refused by a pre-send check.
    let mut f = d04_host(
        &root,
        vec![
            view(SESSION, GENERATION, true, true),
            view(SERVICE, 1, false, true),
        ],
        Some(true),
        None,
    );
    assert_eq!(
        f.host.stop(),
        IoReport::Refused {
            reason: "protected_session"
        },
    );
    assert_eq!(f.stops.load(Ordering::Relaxed), 0, "nothing was sent");

    // The cause is gone — the session is this attempt's and unprotected.
    *f.listing.lock().expect("lock") = d04_listing();
    let second = f.host.stop();

    assert_eq!(
        second,
        IoReport::Done,
        "a refusal that sent nothing must not have taken the gate"
    );
    assert_eq!(f.stops.load(Ordering::Relaxed), 1);
    assert!(!alive(&f.sessions, SESSION));
}

fn stop_stage(root: &std::path::Path) -> String {
    let journal = aigentry_runtime::attempt_store::Journal::open(root).expect("journal opens");
    format!("{:?}", journal.status(TASK, ATTEMPT, "stop"))
}

/// The two halves of the ordering, read from the journal itself: a pre-send
/// refusal writes **no** stop row, and a lost acknowledgement leaves the row
/// `Pending` — unknown stays unknown and is never cleared.
#[test]
fn a_pre_send_refusal_writes_no_stop_row_and_a_lost_ack_leaves_it_pending() {
    let root = journal_root();
    let mut f = d04_host(
        &root,
        vec![
            view(SESSION, GENERATION, true, true),
            view(SERVICE, 1, false, true),
        ],
        // The answer would be lost if it were ever sent.
        None,
        Some(vec![view(SERVICE, 1, false, true)]),
    );

    assert_eq!(
        f.host.stop(),
        IoReport::Refused {
            reason: "protected_session"
        },
    );
    assert_eq!(
        stop_stage(&root),
        "Ok(Absent)",
        "a refusal that sent nothing leaves no stop row"
    );

    *f.listing.lock().expect("lock") = d04_listing();
    assert_eq!(f.host.stop(), IoReport::Unresolved { reason: "stop_ack" },);
    assert_eq!(
        stop_stage(&root),
        "Ok(Pending)",
        "a lost answer after the reservation stays pending, exactly as before"
    );
    assert_eq!(f.stops.load(Ordering::Relaxed), 1);
}

// =========================================================================
// Part 1 — wind-down asks the policy (pol6)
// =========================================================================

/// A stop whose **enforcement proof has expired** must not proceed.
///
/// pol6 refuses a wind-down whose `stop_enforceable` fact is not observed true:
/// a stop sent into the dark is not cleanup, it is a message nobody can confirm.
/// Expiry is not withdrawal — the starting approval is untouched here, and the
/// two withdrawal cases below still hold.
#[test]
fn a_stop_still_proceeds_once_its_enforcement_proof_has_expired() {
    let root = journal_root();
    let clock = TestClock::new();
    let mut t = trusted_clocked(&root, &[Capability::ProcessTool], &clock, 50);
    t.delivery_decision = Some(delivery_approval(APPROVER));
    t.wind_down_decision = Some(wind_down_approval(APPROVER));
    let (mut backend, _creates, _seen, _reads) = sessions_counted(
        CreateAnswer::Created,
        vec![created_view(), view(SERVICE, 1, false, true)],
    );
    let sessions: Terminals = std::sync::Arc::new(std::sync::Mutex::new(vec![
        FakeTerminal::new(SESSION, GENERATION),
        FakeTerminal::new(SERVICE, 1),
    ]));
    backend.sessions = sessions.clone();
    // **pol10.** This backend witnesses its own creations, so once the proof
    // expires leg 1 rests on the record *and* the witness. Without one the
    // answer is now `wind_down_unwitnessed`, pinned in its own case below.
    backend.creation_identity = Some("birth-1".to_string());
    let stops = backend.stops.clone();
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec_winding_down(Operation::SessionCreate)),
        t,
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable and approved at bootstrap");
    assert!(matches!(host.create(), CreateReport::Created { .. }));

    // The proof the entry holds expires. Nothing was withdrawn.
    clock.advance(51);

    let report = host.stop();

    // Positive route 2 of the stop rule: the enforcement proof expired.
    //
    // **Changed expectation (pol8).** Old: `Refused { wind_down_unenforceable }`
    // with `stops == 0`, the session alive and `stop_stage == "Ok(Absent)"` —
    // "a stop that cannot be confirmed is refused, not sent".
    //
    // pol8 splits enforceability into the engine's own record that the scope was
    // armed when the session was declared, which survives the proof's expiry,
    // and the caller's observation that the session is reachable now, which the
    // pre-send check just made. Both hold here, so the stop proceeds. The entry
    // did not decide this and has no exception for it: the gate is the engine's.
    assert_eq!(report, IoReport::Done);
    assert_eq!(stops.load(Ordering::Relaxed), 1, "and it was sent once");
    assert!(!alive(&sessions, SESSION), "the session really ended");
    assert_eq!(
        stop_stage(&root),
        "Ok(Completed)",
        "and the stop settled on its own row"
    );
}

/// Pol6 judges the wind-down on its own declaration and its own act. A
/// revocation recorded against *that act* refuses the stop and says so — and
/// says nothing about delivery, which is a different answer to a different act.
#[test]
fn a_wind_down_revoked_for_its_own_act_is_refused_while_delivery_stands() {
    let root = journal_root();
    let d = d04_host_decided(
        &root,
        vec![created_view()],
        Some(true),
        None,
        Some(wind_down_decision(ConsentState::Revoked)),
        Some(delivery_approval(APPROVER)),
    );
    let mut d = d;

    assert_eq!(
        d.host.stop(),
        IoReport::Refused {
            reason: "consent_revoked"
        },
        "the revocation of the wind-down act refuses the wind-down"
    );
    assert_eq!(d.stops.load(Ordering::Relaxed), 0, "nothing was sent");
    assert!(alive(&d.sessions, SESSION));
    assert_eq!(stop_stage(&root), "Ok(Absent)", "and no row was reserved");
    assert_eq!(
        d.host.deliver("ls -la"),
        IoReport::Done,
        "and delivery, whose own act was approved, is untouched"
    );
}

/// The reverse direction of the same independence: delivery refused for its own
/// act, the wind-down still permitted.
#[test]
fn a_delivery_refused_for_its_own_act_leaves_the_wind_down_standing() {
    let root = journal_root();
    let mut d = d04_host_decided(
        &root,
        vec![created_view()],
        Some(true),
        None,
        Some(wind_down_approval(APPROVER)),
        Some(delivery_decision(ConsentState::Refused)),
    );

    assert!(
        matches!(d.host.deliver("ls -la"), IoReport::Refused { .. }),
        "the refusal of the delivery act refuses delivery"
    );
    assert_eq!(d.host.stop(), IoReport::Done, "and the stop still proceeds");
    assert_eq!(d.stops.load(Ordering::Relaxed), 1);
}

/// The stricter of the two readings of a lost enforcement proof, implemented
/// here: a detach destroys nothing, but it is still an act on a session this
/// attempt claims to own, and the proof is the only thing that says the claim
/// can still be enforced. Without it the entry asks for nothing.
///
/// The other reading — that a detach, destroying nothing, could be allowed on a
/// lost proof — is recorded as an open question in `out/Host10.md`.
#[test]
fn a_release_is_never_refused_for_enforceability() {
    let root = journal_root();
    let clock = TestClock::new();
    let mut t = trusted_clocked(&root, &[Capability::ProcessTool], &clock, 50);
    t.delivery_decision = Some(delivery_approval(APPROVER));
    t.wind_down_decision = Some(wind_down_approval(APPROVER));
    let (mut backend, _creates, _seen, _reads) =
        sessions_counted(CreateAnswer::Created, vec![created_view()]);
    let sessions: Terminals = std::sync::Arc::new(std::sync::Mutex::new(vec![FakeTerminal::new(
        SESSION, GENERATION,
    )]));
    backend.sessions = sessions.clone();
    let detaches = backend.detaches.clone();
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec_winding_down(Operation::SessionCreate)),
        t,
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable and approved at bootstrap");
    assert!(matches!(host.create(), CreateReport::Created { .. }));

    clock.advance(51);

    // **Changed expectation (pol8).** Old: `Refused { wind_down_unenforceable }`
    // with `detaches == 0` — Host10's stricter reading, which the entry chose
    // while the engine could not tell a release from a stop.
    //
    // pol8 makes the distinction itself: a release consults enforceability not
    // at all, because destroying nothing cannot be made safer by refusing it,
    // and refusing it only leaves a viewer nobody can put down. So the refusal
    // goes away by the engine's rule, not by an exception in the entry — the
    // open question from `host10-detach-question.md` is answered and closed.
    assert_eq!(host.detach(), IoReport::Done);
    assert_eq!(detaches.load(Ordering::Relaxed), 1, "the release was sent");
    assert!(
        alive(&sessions, SESSION),
        "and a release still destroys nothing"
    );
}

// ============================================================ pol7 adoption

/// A grant naming a tool with a reserved prefix declares **nothing** (pol7).
/// The entry reads the report and refuses at declaration time, with its own
/// words handed back, instead of handing out a handle over a scope that is not
/// there — and nothing is started.
#[test]
fn a_rejected_declaration_is_refused_at_declaration_time_and_arms_nothing() {
    let root = journal_root();
    let mut reserved = spec(Operation::SessionCreate);
    reserved.command = "stop:/bin/sh";
    let (backend, creates, _seen) = sessions(CreateAnswer::Created, vec![created_view()]);
    let denial = SessionHost::bootstrap(
        Allowance::new(reserved),
        trusted(
            &root,
            &[Capability::ProcessTool],
            Some(approval("stop:/bin/sh")),
        ),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect_err("a rejected declaration is not a scope");

    match denial {
        HostDenial::DeclarationRejected { what, names } => {
            assert_eq!(what, "grant");
            assert_eq!(names, vec!["stop:/bin/sh".to_string()]);
        }
        other => panic!("the entry's own typed refusal, not a late closed scope: {other:?}"),
    }
    assert_eq!(
        creates.load(Ordering::Relaxed),
        0,
        "and nothing was created"
    );
}

/// The delivery approval the policy owner calls out as "silent since pol4".
///
/// In this tree it is **not** silent: the entry has recorded delivery decisions
/// with `record_for` since Host8, so a delivery really is authorised. What is
/// silent is the act-blind spelling of the same target — recorded the old way it
/// authorises nothing, which is the finding, demonstrated rather than assumed.
#[test]
fn a_delivery_approval_works_act_named_and_is_silent_act_blind() {
    let root = journal_root();
    let (mut host, sessions, _) = io_host(&root, two_terminals(), Some(true), true);

    // Act-named: the record the entry actually builds and uses.
    assert_eq!(host.deliver("ls -la"), IoReport::Done);
    assert_eq!(terminal(&sessions, SESSION).delivered, vec!["ls -la"]);

    // Act-blind, same change, same revision, same `deliver:<tool>` target: the
    // ledger answers nothing for the delivery act, so no record can be read for
    // it at all. Silence here is the defect pol4 introduced and pol7 makes
    // total — not something this entry depends on.
    let mut blind = ConsentLedger::new();
    blind.record(
        ConsentKey {
            change: CHANGE.to_string(),
            revision: REVISION,
            target: format!("{DELIVER_TARGET_PREFIX}{COMMAND}"),
        },
        ConsentState::Approved {
            approver: APPROVER.to_string(),
        },
    );
    assert!(
        ApprovalRecord::read_delivery(&blind, CHANGE, REVISION, COMMAND).is_none(),
        "an act-blind record at the delivery target is not a delivery decision"
    );
}

// ============================================================ pol8 adoption

/// Wave14Review: a refusal recorded **at the wind-down target** but without
/// naming an act was dropped on the way into the engine, and the wind-down was
/// then permitted — a refusal that refused nothing. Somebody said no to the
/// cleanup and the cleanup happened.
///
/// It must refuse. The act-blind record is still not an *approval* of anything
/// (pol7 made act-blind records authorise nothing); but a refusal is not an
/// authorisation, and dropping it is how a "no" became a "yes".
#[test]
fn a_refusal_at_the_wind_down_target_without_an_act_still_refuses() {
    let root = journal_root();
    let mut ledger = ConsentLedger::new();
    let target = format!("stop:{COMMAND}");
    ledger.record(
        ConsentKey {
            change: CHANGE.to_string(),
            revision: REVISION,
            target: target.clone(),
        },
        ConsentState::Refused,
    );
    let refusal = Box::leak(Box::new(
        ApprovalRecord::read(&ledger, CHANGE, REVISION, &target).expect("a decision exists"),
    ));
    let mut d = d04_host_decided(
        &root,
        vec![created_view()],
        Some(true),
        None,
        Some(refusal),
        Some(delivery_approval(APPROVER)),
    );

    assert_eq!(
        d.host.stop(),
        IoReport::Refused {
            reason: "consent_refused"
        },
        "a refusal recorded at the wind-down's own target refuses it"
    );
    assert_eq!(d.stops.load(Ordering::Relaxed), 0, "and nothing was sent");
    assert!(alive(&d.sessions, SESSION));
    assert_eq!(stop_stage(&root), "Ok(Absent)", "and no row was reserved");
}

/// A permit minted by one engine is refused at another (pol8 carries the
/// minting engine's identity on it and answers `AuthoritySuperseded`).
///
/// At the entry the same rule has to hold through the only shape it can take
/// here: a **second handle** over the very same session, with its own engine.
/// Permits never leave `wind_down_permit` — there is no argument, field or
/// accessor through which one could be handed to another handle — so the entry
/// cannot present a foreign permit at all. What it can do is try to wind down a
/// session whose declaration lives in somebody else's engine, which is the same
/// mistake one layer up, and that is refused before anything is sent.
#[test]
fn a_second_handles_engine_cannot_wind_down_the_first_handles_session() {
    let root = journal_root();
    let first = d04_host(&root, vec![created_view()], Some(true), None);
    // The first handle created the session, so its engine holds the one
    // declaration for it.
    assert!(alive(&first.sessions, SESSION));

    // A second handle for the same allowance, with its own engine and its own
    // probe. It did **not** create this session, so it declared nothing.
    let (mut backend, _creates, _seen, _reads) =
        sessions_counted(CreateAnswer::Created, vec![created_view()]);
    backend.sessions = first.sessions.clone();
    let stops = backend.stops.clone();
    let mut second = SessionHost::bootstrap(
        Allowance::new(spec_winding_down(Operation::SessionCreate)),
        winding_down(&journal_root()),
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("its own bootstrap is fine; the declaration is not its");

    // Refused at the ownership half, which is reached first: the second handle
    // has no creation receipt for this id and generation, so it never gets as
    // far as presenting its engine with a wind-down at all. The engine's
    // `AuthoritySuperseded` sits behind this and is unreachable from the entry
    // for the reason in the doc above — nothing weaker is accepted here, and
    // the refusal is recorded as the one that actually fires.
    assert_eq!(
        second.stop(),
        IoReport::Refused {
            reason: "not_owned"
        },
        "the other engine's declaration is not this engine's authority"
    );
    assert_eq!(stops.load(Ordering::Relaxed), 0, "and nothing was sent");
    assert!(
        alive(&first.sessions, SESSION),
        "the first handle's session is untouched"
    );
}

// ================================================== the stop rule, explicit
// Three legs: (1) the engine recorded this session, (2) ownership observed
// now, (3) the session observed reachable now. Each refuses alone. A current
// enforcement proof and an unwithdrawn scope are deliberately **not** legs.

/// Leg 1 alone. The handle creates and owns the session — ownership and
/// reachability both hold — but its allowance never asked for wind-down
/// authority, so nothing was ever declared for this session and the engine has
/// no record of it. The stop is refused on that leg and nothing is sent.
#[test]
fn leg1_a_session_the_engine_never_recorded_cannot_be_stopped() {
    let root = journal_root();
    let (mut host, sessions, _) = io_host(&root, two_terminals(), Some(true), true);

    assert_eq!(
        host.stop(),
        IoReport::Refused {
            reason: "wind_down_undeclared"
        },
        "no declaration, no stop — whatever else holds"
    );
    assert!(alive(&sessions, SESSION), "and the session is untouched");
    assert_eq!(stop_stage(&root), "Ok(Absent)", "and no row was reserved");
}

/// Leg 2 alone: ownership observed **false**. The session is declared and
/// reachable, but the server reports it held for another attempt.
///
/// Honest about which layer answers: the entry's own pre-send check reaches
/// this before the engine does, so the refusal is `not_owned` from the client
/// rather than `wind_down_not_owned` from the policy. Both mean the same thing
/// and neither sends anything; the engine's leg is the backstop, not the first
/// line. Asserted as it actually behaves.
#[test]
fn leg2_a_session_owned_by_another_attempt_cannot_be_stopped() {
    let root = journal_root();
    let mut d = d04_host_decided(
        &root,
        vec![view(SESSION, GENERATION, false, false)],
        Some(true),
        None,
        Some(wind_down_approval(APPROVER)),
        Some(delivery_approval(APPROVER)),
    );

    assert_eq!(
        d.host.stop(),
        IoReport::Refused {
            reason: "not_owned"
        },
        "ownership is observed false, so the stop is refused"
    );
    assert_eq!(d.stops.load(Ordering::Relaxed), 0, "and nothing was sent");
    assert_eq!(stop_stage(&root), "Ok(Absent)", "and no row was reserved");
}

/// Leg 3 alone: the session is **not observed reachable**. It is declared and
/// this attempt's receipt still names it, but the server cannot answer about
/// it now, so nothing current is known.
///
/// Same honesty as leg 2: the pre-send re-query is what fails, so the answer is
/// `identity_unconfirmed` from the entry and the engine's
/// `WindDownUnobserved` never has to fire. An unanswered probe is not a
/// negative answer and is never read as one.
#[test]
fn leg3_a_session_that_cannot_be_reached_now_is_not_stopped() {
    let root = journal_root();
    let mut d = d04_host_decided(
        &root,
        Vec::new(),
        Some(true),
        None,
        Some(wind_down_approval(APPROVER)),
        Some(delivery_approval(APPROVER)),
    );

    assert_eq!(
        d.host.stop(),
        IoReport::Refused {
            reason: "identity_unconfirmed"
        },
        "nothing current is known about the target, so nothing is ended"
    );
    assert_eq!(d.stops.load(Ordering::Relaxed), 0, "and nothing was sent");
    assert_eq!(stop_stage(&root), "Ok(Absent)", "and no row was reserved");
}

// ============================================ the session-link intent gate

/// **Characterization, not a Red** — and the measurement that says so is
/// `802-red-screen-after-stop.log`: with the gate disabled this read is
/// refused `not_owned`, because the session is gone from the listing and
/// ownership fails. The entry does **not** act in a state the kernel forbids
/// here; it already refuses, less precisely.
///
/// What the gate changes is whose reason is given: the service confirmed the
/// stop, so the kernel's view of this session is `Ended`, and `already_ended`
/// says what actually happened instead of blaming ownership.
#[test]
fn a_screen_read_after_a_confirmed_stop_is_refused_by_the_kernels_rule() {
    let root = journal_root();
    let mut d = d04_host(&root, vec![created_view()], Some(true), None);

    assert_eq!(d.host.stop(), IoReport::Done, "the session really ended");
    assert!(!alive(&d.sessions, SESSION));

    assert_eq!(
        d.host.read_screen(5, "anything"),
        Err(IoReport::Refused {
            reason: "already_ended"
        }),
        "the kernel's own reason, reported as the kernel's"
    );
}

/// The decision the gate deliberately does **not** take, pinned so it cannot
/// drift: a stop after this entry released its viewer still proceeds.
///
/// The kernel would refuse a `Cancel` there with `LinkDetached`, and that
/// answer is not borrowed: a released viewer destroys nothing, the session is
/// still running and still this attempt's, and the stop rule says an attempt
/// must be able to end what it started. Honouring the kernel here would strand
/// exactly that session.
#[test]
fn a_stop_after_the_link_was_released_still_proceeds() {
    let root = journal_root();
    let mut d = d04_host(&root, vec![created_view()], Some(true), None);

    assert_eq!(d.host.detach(), IoReport::Done, "the link is let go");

    assert_eq!(
        d.host.stop(),
        IoReport::Done,
        "and the attempt can still end the session it started"
    );
    assert_eq!(d.stops.load(Ordering::Relaxed), 1);
    assert!(!alive(&d.sessions, SESSION));
}

// ---------------------------------------------------------------------------
// J6QA F3 / J5QA F3 — one approval seam for every act.
//
// `read_for` is documented as the act-named reader for every capability, and
// `read_wind_down` as pol6's special case for one act. Both must answer the
// same question the same way. They do not: `read_for` stores
// `Action::target()` (the bare tool) while every consumer compares
// `Action::consent_target()` (`stop:<tool>`, `release:<tool>`, pol8). The two
// findings are the two halves of that one mismatch.
// ---------------------------------------------------------------------------

/// **J6QA F3 — the fail-open half.** A revocation of the stop act, read through
/// `read_for`, must refuse the stop. A wind-down needs no consent to *proceed*,
/// so a dropped refusal is not a missing approval — it is somebody's "no"
/// turned into a "yes", with the session actually ended.
#[test]
fn j6qa_f3_a_stop_revoked_and_read_the_other_way_still_refuses() {
    let root = journal_root();
    let mut d = d04_host_decided(
        &root,
        vec![created_view()],
        Some(true),
        None,
        Some(verb_decision_read_for(
            WindDownVerb::Stop,
            ConsentState::Revoked,
        )),
        Some(delivery_approval(APPROVER)),
    );

    assert_eq!(
        d.host.stop(),
        IoReport::Refused {
            reason: "consent_revoked"
        },
        "the revocation refuses the stop whichever reader found it"
    );
    assert_eq!(d.stops.load(Ordering::Relaxed), 0, "nothing was sent");
    assert!(
        alive(&d.sessions, SESSION),
        "and the session is still alive"
    );
    assert_eq!(stop_stage(&root), "Ok(Absent)", "and no row was reserved");
}

/// The **delivery** approval for the very same act, read through `read_for`
/// instead of `read_delivery`.
fn delivery_approval_read_for(approver: &str) -> &'static ApprovalRecord {
    let action = Action::Deliver {
        tool: COMMAND.to_string(),
    };
    let mut ledger = ConsentLedger::new();
    ledger.record_for(
        ActKey::for_action(&action, CHANGE, REVISION),
        ConsentState::Approved {
            approver: approver.to_string(),
        },
    );
    Box::leak(Box::new(
        ApprovalRecord::read_for(&ledger, CHANGE, REVISION, &action).expect("a decision"),
    ))
}

/// **J5QA F3 — the fail-closed half, on delivery.** The same approval for the
/// same delivery act, read through `read_for`, must deliver exactly as
/// `read_delivery` does. Today it is refused for naming "another target"
/// although it names precisely this one.
///
/// Measured on the stop first and **it was not a Red there**: a wind-down needs
/// no approval to proceed, so a dropped approval changes nothing. Delivery is
/// where the dropped approval is visible, which is what J5QA reported.
#[test]
fn j5qa_f3_a_delivery_approved_and_read_the_other_way_is_still_an_approval() {
    let root = journal_root();
    let mut d = d04_host_decided(
        &root,
        vec![created_view()],
        Some(true),
        None,
        None,
        Some(delivery_approval_read_for(APPROVER)),
    );

    assert_eq!(
        d.host.deliver("ls -la"),
        IoReport::Done,
        "an approval for this act is an approval whichever reader found it"
    );
    assert!(
        !terminal(&d.sessions, SESSION).delivered.is_empty(),
        "and the text really reached the session"
    );
}

// ===========================================================================
// pol10 — the birth witness
// ===========================================================================

/// **The documented narrowing, pinned rather than discovered.** pol10: a scope
/// that declared without a witness may stop while it holds *current*
/// enforceable evidence, and once that evidence is withdrawn leg 1 would rest
/// on a record alone — so the answer is `WindDownUnwitnessed`.
///
/// Measured: before this field existed both this and the witnessed case above
/// answered `Done`. The difference between them is one fact, the creation
/// identity the backend reports, and nothing the entry chose.
#[test]
fn pol10_an_unwitnessed_scope_cannot_stop_once_its_approval_is_withdrawn() {
    let root = journal_root();
    let mut f = d04_host(&root, d04_listing(), Some(true), None);
    f.host.withdraw();

    assert_eq!(
        f.host.stop(),
        IoReport::Refused {
            reason: "wind_down_unwitnessed"
        },
        "no witness, no current evidence: leg 1 would rest on a record alone"
    );
    assert_eq!(
        f.stops.load(Ordering::Relaxed),
        0,
        "and nothing was sent: that is what the refusal means"
    );
    assert!(alive(&f.sessions, SESSION), "the session is untouched");
}

/// And the refusal is **its own**, not folded into `wind_down_undeclared`.
/// pol10 keeps the witness out of `SessionRef` precisely so that an unwitnessed
/// request says it is unwitnessed instead of claiming nothing was declared —
/// the two would send a reader looking in different places.
#[test]
fn pol10_unwitnessed_is_not_reported_as_undeclared() {
    let root = journal_root();
    let mut f = d04_host(&root, d04_listing(), Some(true), None);
    f.host.withdraw();
    let refused = f.host.stop();
    assert_ne!(
        refused,
        IoReport::Refused {
            reason: "wind_down_undeclared"
        },
        "the session WAS declared; only the witness is missing"
    );
    assert_eq!(
        refused,
        IoReport::Refused {
            reason: "wind_down_unwitnessed"
        }
    );
}

/// The witness is **derived, not chosen**: two different observed creation
/// identities give two different witnesses, and the same one gives the same.
/// Wave23Review asked for the derivation to be named; this is it measured
/// through the entry rather than asserted in prose.
#[test]
fn pol10_the_witness_follows_the_observed_creation_identity() {
    let first = journal_root();
    let mut a = d04_host_full(
        &first,
        d04_listing(),
        Some(true),
        None,
        Some(wind_down_approval(APPROVER)),
        Some(delivery_approval(APPROVER)),
        Some("birth-1"),
    );
    a.host.withdraw();
    assert_eq!(a.host.stop(), IoReport::Done, "a witnessed scope may stop");

    // A backend that reports nothing is the only difference.
    let second = journal_root();
    let mut b = d04_host_full(
        &second,
        d04_listing(),
        Some(true),
        None,
        Some(wind_down_approval(APPROVER)),
        Some(delivery_approval(APPROVER)),
        None,
    );
    b.host.withdraw();
    assert_eq!(
        b.host.stop(),
        IoReport::Refused {
            reason: "wind_down_unwitnessed"
        },
        "and an unwitnessed one may not — one observed fact apart"
    );
}

// ===========================================================================
// Host16 (b) — a delivery whose answer was lost
// ===========================================================================

/// **The Red, stated as what today's code does before anything changes.**
///
/// Wave23Review (iii): `deliver_no_enter` records into `delivered` only on
/// `Outcome::Done`, so after an `Unknown` answer a second `deliver` passes both
/// gates and fires the transport again. The text is then on the line twice and
/// the one gated keystroke submits doubled text — `10-journeys.md:40` requires
/// "정확한 대상만 1회 수신".
///
/// The controller's decision for this cut: after a delivery whose answer was
/// lost, the same target refuses a further delivery **until the screen has been
/// read**. This case pins the refusal and the send count.
#[test]
fn host16_a_delivery_with_a_lost_answer_refuses_a_blind_second_delivery() {
    let root = journal_root();
    let mut f = d04_host_delivering(&root, None, true);

    // The text lands; the acknowledgement does not come back.
    assert_eq!(
        f.host.deliver("ls -l"),
        IoReport::Unresolved {
            reason: "deliver_ack"
        },
        "a lost delivery answer is unresolved, not done and not refused"
    );
    assert_eq!(
        terminal(&f.sessions, SESSION).delivered,
        vec!["ls -l".to_string()],
        "and it really did land: that is why a blind re-send doubles it"
    );

    // The caller, knowing nothing, asks again.
    let second = f.host.deliver("ls -l");

    assert_eq!(
        second,
        IoReport::Refused {
            reason: "delivery_unresolved"
        },
        "MEASURED BEFORE THE FIX: this returned Unresolved{{deliver_ack}} and \
         the transport fired a second time"
    );
    assert_eq!(
        terminal(&f.sessions, SESSION).delivered,
        vec!["ls -l".to_string()],
        "exactly once on the line (E2E08: 정확한 대상만 1회 수신)"
    );
}

/// Reading the screen is what resolves it, and the two answers differ.
///
/// **Seen** — the delivery is done and is not re-sent: a further delivery of
/// the same text is still refused, because repeating it would be the second
/// receipt E2E08 forbids.
#[test]
fn host16_a_screen_that_shows_the_delivery_closes_it_without_a_resend() {
    let root = journal_root();
    let mut f = d04_host_delivering(&root, None, true);
    assert!(matches!(
        f.host.deliver("ls -l"),
        IoReport::Unresolved { .. }
    ));

    let seen = f
        .host
        .read_screen(4, "ls -l")
        .expect("the screen is readable");
    assert!(seen.seen, "the text is on the screen");

    assert_eq!(
        f.host.deliver("ls -l"),
        IoReport::Refused {
            reason: "delivery_already_landed"
        },
        "seen means done, and done is not re-sent"
    );
    assert_eq!(
        terminal(&f.sessions, SESSION).delivered.len(),
        1,
        "still once"
    );
}

/// **Not seen** — a re-send is allowed, and is recorded as a re-send rather
/// than as a first delivery.
#[test]
fn host16_a_screen_without_the_delivery_allows_a_recorded_resend() {
    let root = journal_root();
    // The other half of a lost answer: nothing arrived at all.
    let mut f = d04_host_delivering(&root, None, false);
    assert!(matches!(
        f.host.deliver("ls -l"),
        IoReport::Unresolved { .. }
    ));
    assert!(
        terminal(&f.sessions, SESSION).delivered.is_empty(),
        "nothing landed, and the caller has no way to know that"
    );

    // Read for the delivered text itself. Only that answers the question the
    // uncertainty is about — a read for some unrelated marker says nothing
    // either way and must leave the delivery exactly as unresolved as it was,
    // which `host16_an_unrelated_read_resolves_nothing` pins.
    let unseen = f
        .host
        .read_screen(4, "ls -l")
        .expect("the screen is readable");
    assert!(!unseen.seen, "the delivery is not on the screen");

    // The re-send is permitted. This fixture's transport keeps losing its
    // answer, so the second attempt is unresolved too — what matters is that it
    // was *not refused*, and that it is recorded as a re-send rather than
    // passing for a first delivery.
    let again = f.host.deliver("ls -l");
    assert_eq!(
        again,
        IoReport::Unresolved {
            reason: "deliver_ack"
        },
        "not seen: the caller may try again, and this transport loses that \
         answer as well"
    );
    assert_eq!(
        f.host.delivery_resends(),
        1,
        "and it is recorded as a re-send, not as a first delivery"
    );
}

/// A read about something else leaves the uncertainty alone. Without this the
/// rule would be trivially escapable: read for any string, see nothing, re-send.
#[test]
fn host16_an_unrelated_read_resolves_nothing() {
    let root = journal_root();
    let mut f = d04_host_delivering(&root, None, true);
    assert!(matches!(
        f.host.deliver("ls -l"),
        IoReport::Unresolved { .. }
    ));

    let other = f
        .host
        .read_screen(4, "not-this-text")
        .expect("the screen is readable");
    assert!(!other.seen);

    assert_eq!(
        f.host.deliver("ls -l"),
        IoReport::Refused {
            reason: "delivery_unresolved"
        },
        "a read about another string is not a read about this delivery"
    );
    assert_eq!(terminal(&f.sessions, SESSION).delivered.len(), 1);
}

/// A handle whose delivery answer is chosen by the case, with the delivery act
/// approved. `None` is the lost acknowledgement.
fn d04_host_delivering(root: &std::path::Path, deliver_answer: Option<bool>, lands: bool) -> D04 {
    let (mut backend, _creates, _seen, _reads) =
        sessions_counted(CreateAnswer::Created, d04_listing());
    let sessions: Terminals = std::sync::Arc::new(std::sync::Mutex::new(vec![
        FakeTerminal::new(SESSION, GENERATION),
        FakeTerminal::new(NEIGHBOUR, GENERATION),
        FakeTerminal::new(SERVICE, 1),
    ]));
    backend.sessions = sessions.clone();
    backend.deliver_answer = deliver_answer;
    backend.deliver_lands = lands;
    backend.screen_answer = true;
    let (detaches, stops) = (backend.detaches.clone(), backend.stops.clone());
    let listing = backend.listing.clone();
    let boot = TrustedBootstrap {
        wind_down_decision: Some(wind_down_approval(APPROVER)),
        delivery_decision: Some(delivery_approval(APPROVER)),
        ..winding_down(root)
    };
    let mut host = SessionHost::bootstrap(
        Allowance::new(spec_winding_down(Operation::SessionCreate)),
        boot,
        &enabling_report(),
        Consumer::Orchestrator,
        backend,
    )
    .expect("enforceable and approved");
    assert!(matches!(host.create(), CreateReport::Created { .. }));
    D04 {
        host,
        sessions,
        detaches,
        stops,
        listing,
    }
}

// ===========================================================================
// Host16 (f) — the condition the kernel attaches to a planned stop
// ===========================================================================

/// **Wave22Review (ii).** `link_allows` was `Ok(_) => None`: it threw away the
/// kernel's plan, and with it the `Condition`. A stop planned after a release
/// carries `ConfirmHostAndGeneration` — re-identify host and generation
/// immediately before acting — and nothing read it, so nothing enforced it.
///
/// The condition is now taken **before** the re-query and discharged against
/// the witness the re-query mints, so the ordering is carried by the type.
/// This case runs that path end to end: release the link, then stop.
#[test]
fn host16_a_stop_after_a_release_is_discharged_by_the_requery() {
    let root = journal_root();
    let mut f = d04_host(&root, d04_listing(), Some(true), None);

    // Let go of the viewer. The session is still running and still ours.
    assert_eq!(f.host.detach(), IoReport::Done);
    assert!(alive(&f.sessions, SESSION), "a release destroys nothing");

    // The stop still proceeds — the condition is satisfiable and satisfied,
    // not a refusal. An attempt must be able to end what it started.
    assert_eq!(
        f.host.stop(),
        IoReport::Done,
        "the re-query discharges ConfirmHostAndGeneration"
    );
    assert_eq!(f.stops.load(Ordering::Relaxed), 1, "sent exactly once");
    assert!(!alive(&f.sessions, SESSION));
}

/// And the discharge is a real gate, not a formality: with the backend no
/// longer able to identify the target, the re-query fails and the stop is
/// refused with nothing sent. The witness is never minted, so there is no way
/// to reach the destructive verb at all.
#[test]
fn host16_a_stop_whose_requery_fails_sends_nothing() {
    let root = journal_root();
    // An empty listing: the backend cannot identify this target any more.
    let mut f = d04_host(&root, Vec::new(), Some(true), None);
    assert_eq!(f.host.detach(), IoReport::Done);

    let report = f.host.stop();
    assert!(
        matches!(report, IoReport::Refused { .. }),
        "no re-identification, no stop: {report:?}"
    );
    assert_eq!(
        f.stops.load(Ordering::Relaxed),
        0,
        "and nothing was sent: that is what the refusal means"
    );
}

/// The entry reads the condition from the kernel's own plan rather than
/// deciding it. Pinned in source, because the failure mode being guarded is
/// precisely a plan that is computed and then discarded.
#[test]
fn host16_the_entry_reads_the_plans_condition_instead_of_dropping_it() {
    let src = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/host.rs"),
    )
    .expect("host.rs is readable");
    assert!(
        src.contains("Planned::RequestStop { condition, .. }"),
        "the condition must be read off the kernel's plan"
    );
    assert!(
        src.contains("fn discharge_condition("),
        "and discharged somewhere nameable"
    );
    assert!(
        !src.contains("decide_intent(&self.link_request(), intent) {\n            Ok(_) => None,"),
        "the plan must not be dropped again"
    );
}

// ---------------------------------------------------------------------------
// Host16 (c) — typing behind the C06 live-link gate.
//
// JoinLib15 did not do this: `link_allows` had exactly one call site, the
// `Close` in `detach`, so no typing path ever consulted the kernel and
// `Refusal::LinkReleasedForTyping` was unreachable from the entry. The kernel
// names the two parts separately (`Typing::Deliver`, `Typing::Submit`)
// because they are two different acts, and both are asked for separately
// here.
//
// The gate is the kernel's, not the entry's: a released viewer cannot type,
// and the reason reported is the kernel's own name. This is distinct from the
// stop, which deliberately does **not** honour the kernel's `Cancel` refusal
// (an attempt must be able to end what it started); typing into a link one has
// let go has no such justification — there is no viewer to type through.
// ---------------------------------------------------------------------------

/// After the entry releases its own link, a delivery is refused with the
/// kernel's name and nothing reaches the session.
#[test]
fn host16_a_released_link_cannot_be_typed_into() {
    let root = journal_root();
    let mut f = d04_host(&root, vec![created_view()], Some(true), None);

    assert_eq!(f.host.detach(), IoReport::Done, "the viewer is let go");

    assert_eq!(
        f.host.deliver("after-the-release"),
        IoReport::Refused {
            reason: "link_released_for_typing",
        },
        "there is no viewer left to type through"
    );
    assert!(
        terminal(&f.sessions, SESSION).delivered.is_empty(),
        "and nothing was sent"
    );
}

/// The submit half is gated under its own part name, not covered incidentally
/// by the delivery's.
#[test]
fn host16_a_released_link_cannot_be_submitted_through() {
    let root = journal_root();
    let mut f = d04_host(&root, vec![created_view()], Some(true), None);

    assert_eq!(f.host.detach(), IoReport::Done);

    assert_eq!(
        f.host.submit(),
        IoReport::Refused {
            reason: "link_released_for_typing",
        },
        "committing needs a live link just as much as delivering does"
    );
}

/// And the gate is a gate, not a blanket refusal: with the link still live,
/// typing proceeds exactly as before.
#[test]
fn host16_a_live_link_still_types() {
    let root = journal_root();
    let mut f = d04_host(&root, vec![created_view()], Some(true), None);

    assert_eq!(f.host.deliver("while-live"), IoReport::Done);
    assert_eq!(
        terminal(&f.sessions, SESSION).delivered,
        vec!["while-live".to_string()]
    );
}

// ------------------------- the durable send-attempt fact, re-homed (Host16)
//
// These two were written into store8's `tests/journal_recovery.rs` in Host16,
// which store10 rightly replaced in this join. They are the entry's questions,
// not the store's, so they live in the entry's own file now. The store9 calls
// they rest on all survive in store10 (`reserve_write_ahead`,
// `mark_dispatched`, `dispatch` at `attempt_store.rs:766`, `:786`, `:821`).

fn departure_root(name: &str) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let dir = journal_root().join(name);
    std::fs::create_dir_all(&dir).expect("root");
    // The journal refuses a root reachable beyond its owner, which is the
    // behaviour under test elsewhere; 0700 is what a real caller must give it.
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).expect("mode");
    dir
}

/// A fresh process can tell a refused submit from one whose answer was lost.
/// `status` says `Pending` for both; only `dispatch` distinguishes them.
#[test]
fn j16_a_fresh_journal_tells_a_refusal_from_a_lost_answer() {
    use aigentry_runtime::attempt_store::{Dispatch, Journal};

    let root = departure_root("j16-departure");

    // Story A: reserved with the promise, then refused. Nothing left.
    {
        let j = Journal::open(&root).expect("journal opens");
        j.reserve_write_ahead("t-1", "refused", "submit")
            .expect("reserved and promised");
        // …and then a refusal: no `mark_dispatched` call at all.
    }
    // Story B: reserved with the promise, and the departure recorded.
    {
        let j = Journal::open(&root).expect("journal opens");
        j.reserve_write_ahead("t-1", "lost", "submit")
            .expect("reserved and promised");
        j.mark_dispatched("t-1", "lost", "submit")
            .expect("the action is now leaving");
        // …and the answer never came back: no `complete`.
    }

    // A process that was not there for either.
    let later = Journal::open(&root).expect("a fresh journal over the same root");
    assert_eq!(
        later.status("t-1", "refused", "submit").expect("readable"),
        later.status("t-1", "lost", "submit").expect("readable"),
        "both are Pending: this is exactly why `status` alone cannot answer it"
    );
    assert_eq!(
        later
            .dispatch("t-1", "refused", "submit")
            .expect("readable"),
        Dispatch::NotSent,
        "provably nothing left"
    );
    assert_eq!(
        later.dispatch("t-1", "lost", "submit").expect("readable"),
        Dispatch::Sent,
        "a departure is recorded: possibly performed, never read as performed"
    );
}

/// A gate reserved **without** the promise is `Unknown`, never `NotSent`: the
/// absence of a record nobody undertook to write proves nothing, so the entry
/// keeps treating it as possibly sent. That is the fail-closed direction, and
/// it is what every pre-store9 row gets.
#[test]
fn j16_a_gate_reserved_without_the_promise_is_unknown_not_notsent() {
    use aigentry_runtime::attempt_store::{Dispatch, Journal};

    let root = departure_root("j16-no-promise");
    let j = Journal::open(&root).expect("journal opens");
    j.reserve("t-1", "old", "submit").expect("reserved");

    assert_eq!(
        Journal::open(&root)
            .expect("fresh")
            .dispatch("t-1", "old", "submit")
            .expect("readable"),
        Dispatch::Unknown
    );
}
