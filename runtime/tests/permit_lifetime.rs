//! C07/C08 acceptance: the lifetime of an issued permit.
//!
//! `PolicyEngine::consume` re-runs the gate chain, so a permit does not survive
//! a plain `withdraw`. What this suite asks is the harder question: does a
//! permit stay dead once the scope's authority is *rebuilt*?
//!
//! Three situations, all reachable through the public API alone:
//!
//!   1. withdraw, then re-declare the same grant and accept a fresh equivalent
//!      proof — an old permit from before the withdrawal must not revive;
//!   2. the proof for a live scope is replaced by a new one — a permit issued
//!      under the old evidence must not ride on the new evidence;
//!   3. a second, equally configured engine — a permit minted by engine A must
//!      not be spendable at engine B.
//!
//! Each is a permit outliving the authority it was issued under. The positive
//! controls below fix the cost of the fix: a freshly issued permit must still
//! work, must still spend exactly once, and other scopes must be untouched.
//!
//! Public `policy` surface only, and the verifier is synthetic — it counts
//! probes and returns a fixed capability set, exactly as in
//! `guard_boundaries.rs`. Nothing here probes a host, reads a real setting,
//! spawns anything or performs any action: `PolicyEngine` only ever judges.

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicU32, Ordering};

use aigentry_runtime::policy::{
    verify_enforcement, Action, Capability, Decision, Denial, EnforcementProof,
    EnforcementVerifier, Grant, Permit, Platform, PolicyEngine, Request, Scope, VerifierId,
};

const VERIFIER: &str = "synthetic-probe";
const ROOT: &str = "/scratch/epoch";
const FILE: &str = "/scratch/epoch/a.txt";

fn verifier_id() -> VerifierId {
    VerifierId(VERIFIER.to_string())
}

fn scope() -> Scope {
    Scope::new("task-epoch", "tester", "sid-epoch", "attempt-epoch")
}

/// Another scope, used only to show withdrawal is not a global halt.
fn other_scope() -> Scope {
    Scope::new("task-epoch", "tester", "sid-epoch", "attempt-other")
}

/// A trusted verifier standing in for a real boundary probe. It counts probes
/// so a test can assert the engine actually consulted it, and reports exactly
/// the capability set it was built with. It never touches the host.
struct CountingVerifier {
    id: VerifierId,
    confined: BTreeSet<Capability>,
    probes: AtomicU32,
}

impl CountingVerifier {
    fn new(id: &str, confined: &[Capability]) -> Self {
        Self {
            id: VerifierId(id.to_string()),
            confined: confined.iter().copied().collect(),
            probes: AtomicU32::new(0),
        }
    }

    fn probes(&self) -> u32 {
        self.probes.load(Ordering::SeqCst)
    }
}

impl EnforcementVerifier for CountingVerifier {
    fn id(&self) -> VerifierId {
        self.id.clone()
    }

    fn probe(&self, _scope: &Scope, _platform: Platform) -> BTreeSet<Capability> {
        self.probes.fetch_add(1, Ordering::SeqCst);
        self.confined.clone()
    }
}

fn read_grant() -> Grant {
    Grant {
        read_roots: [ROOT.to_string()].into_iter().collect(),
        write_roots: BTreeSet::new(),
        tools: BTreeSet::new(),
        hosts: BTreeSet::new(),
        outbox: None,
    }
}

fn read_request(scope: Scope) -> Request {
    Request {
        scope,
        action: Action::Read {
            path: FILE.to_string(),
        },
        change: None,
        revision: 1,
    }
}

/// Mints a proof for `scope` from `verifier`, asserting the probe really ran.
fn proof_for(verifier: &CountingVerifier, scope: &Scope) -> EnforcementProof {
    let before = verifier.probes();
    let proof = verify_enforcement(verifier, scope, Platform::Darwin)
        .expect("a confined capability set must mint a proof");
    assert_eq!(
        verifier.probes(),
        before + 1,
        "the proof must come from an actual probe, not from the caller"
    );
    assert_eq!(proof.scope(), scope, "a proof is bound to its scope");
    assert!(
        proof.covers(Capability::FilesystemRead),
        "the probe covered the capability under test"
    );
    proof
}

/// A live engine for `scope`: declared grant plus accepted enforcement proof.
fn armed_engine(verifier: &CountingVerifier) -> PolicyEngine {
    let mut engine = PolicyEngine::new(Platform::Darwin, [verifier_id()]);
    assert!(engine.declare(scope(), read_grant()).accepted());
    engine
        .accept_enforcement(proof_for(verifier, &scope()))
        .expect("a trusted, same-platform, same-scope proof is accepted");
    engine
}

/// Issues one permit for the scope under test, asserting it was allowed.
fn issue(engine: &mut PolicyEngine) -> Permit {
    match engine.evaluate(&read_request(scope())) {
        Decision::Allow(permit) => {
            assert_eq!(permit.scope(), &scope());
            assert_eq!(permit.capability(), Capability::FilesystemRead);
            assert_eq!(permit.target(), FILE);
            permit
        }
        other => panic!("expected a permit for a fully armed scope, got {other:?}"),
    }
}

// ── controls: the behaviour a fix must not break ────────────────────────────

#[test]
fn control_a_fresh_permit_is_spendable_once() {
    let verifier = CountingVerifier::new(VERIFIER, &[Capability::FilesystemRead]);
    let mut engine = armed_engine(&verifier);
    let permit = issue(&mut engine);

    engine.consume(&permit).expect("a fresh permit spends once");
    assert_eq!(
        engine.consume(&permit),
        Err(Denial::PermitAlreadyUsed),
        "a permit is single-use"
    );
}

#[test]
fn control_a_plain_withdrawal_kills_an_outstanding_permit() {
    let verifier = CountingVerifier::new(VERIFIER, &[Capability::FilesystemRead]);
    let mut engine = armed_engine(&verifier);
    let permit = issue(&mut engine);

    engine.withdraw(&scope());
    assert_eq!(
        engine.consume(&permit),
        Err(Denial::UnknownScope),
        "withdrawal alone already stops an outstanding permit"
    );
}

#[test]
fn control_withdrawal_leaves_other_scopes_alone() {
    let verifier = CountingVerifier::new(VERIFIER, &[Capability::FilesystemRead]);
    let mut engine = PolicyEngine::new(Platform::Darwin, [verifier_id()]);
    for s in [scope(), other_scope()] {
        assert!(engine.declare(s.clone(), read_grant()).accepted());
        engine
            .accept_enforcement(proof_for(&verifier, &s))
            .expect("each scope arms independently");
    }
    let theirs = match engine.evaluate(&read_request(other_scope())) {
        Decision::Allow(permit) => permit,
        other => panic!("the neighbouring scope must be allowed, got {other:?}"),
    };

    engine.withdraw(&scope());

    engine
        .consume(&theirs)
        .expect("withdrawing one scope is not a global halt");
    match engine.evaluate(&read_request(other_scope())) {
        Decision::Allow(_) => {}
        other => panic!("the neighbouring scope keeps working, got {other:?}"),
    }
}

// ── C07/C08 target: a permit must not outlive the authority it was issued under

#[test]
fn target_old_permit_dies_across_withdraw_and_redeclare() {
    let verifier = CountingVerifier::new(VERIFIER, &[Capability::FilesystemRead]);
    let mut engine = armed_engine(&verifier);
    let stale = issue(&mut engine);

    // The scope's authority is torn down and then rebuilt, identically: same
    // grant, and a fresh proof from a fresh probe of the same verifier.
    engine.withdraw(&scope());
    assert!(engine.declare(scope(), read_grant()).accepted());
    engine
        .accept_enforcement(proof_for(&verifier, &scope()))
        .expect("re-arming a scope is allowed");

    // A new permit is of course fine — that is the control inside this test.
    let fresh = issue(&mut engine);
    assert_eq!(fresh.scope(), stale.scope(), "same scope, rebuilt");

    // The question: the permit from *before* the withdrawal. Re-running the
    // gates cannot tell the two apart, because the rebuilt authority satisfies
    // every gate again. Something must mark the generation it was issued under.
    assert!(
        engine.consume(&stale).is_err(),
        "a permit issued before the withdrawal must not revive when the scope \
         is re-declared with an equivalent grant and a fresh equivalent proof"
    );
}

#[test]
fn target_old_permit_dies_when_the_proof_is_replaced() {
    let first = CountingVerifier::new(VERIFIER, &[Capability::FilesystemRead]);
    let mut engine = armed_engine(&first);
    let stale = issue(&mut engine);

    // The evidence the permit was issued under is replaced by new evidence,
    // with no withdrawal in between: a re-probe of the same boundary.
    engine
        .accept_enforcement(proof_for(&first, &scope()))
        .expect("replacing a scope's proof is allowed");

    assert!(
        engine.consume(&stale).is_err(),
        "a permit issued under the previous enforcement proof must not be \
         spent on evidence it was not issued against"
    );
}

#[test]
fn target_permit_is_not_portable_to_an_equally_configured_engine() {
    let verifier = CountingVerifier::new(VERIFIER, &[Capability::FilesystemRead]);
    let mut issuing = armed_engine(&verifier);
    let permit = issue(&mut issuing);

    // A second engine with the same platform, the same trusted verifier, the
    // same grant and its own fresh proof. Every gate passes there too, and its
    // spent-permit set is empty.
    let mut elsewhere = armed_engine(&verifier);

    assert!(
        elsewhere.consume(&permit).is_err(),
        "a permit minted by one engine must not be spendable at another, \
         however identically that other engine is configured"
    );
}

#[test]
fn target_a_permit_spent_here_is_not_respendable_there() {
    let verifier = CountingVerifier::new(VERIFIER, &[Capability::FilesystemRead]);
    let mut issuing = armed_engine(&verifier);
    let permit = issue(&mut issuing);
    issuing
        .consume(&permit)
        .expect("spent once at its own engine");

    let mut elsewhere = armed_engine(&verifier);
    assert_eq!(
        elsewhere.consume(&permit),
        Err(Denial::PermitAlreadyUsed),
        "single-use must not be defeated by carrying a spent permit to an \
         equally configured engine"
    );
}
