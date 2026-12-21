//! Independent acceptance for the strict proof path: engine-owned origin,
//! authority, trust, scope binding, injected expiry at probe and at consume,
//! grant replacement, downgrade, and a positive consumption control.
//!
//! Migrated to the bootstrapped enforcement API (`W4bApi.md`): the prober is
//! owned by the engine from `EnforcementBootstrap::new`, so there is no
//! per-call verifier parameter any more. Every adversarial case from the
//! caller-supplied era is kept — the ones that used to hand a hostile prober in
//! per call are now expressed by bootstrapping that prober instead, which is
//! the only route the new surface leaves.
//!
//! Public `policy` surface only. The prober is a synthetic counter — it never
//! probes a host, reads a setting or performs an action, and the clock is
//! injected so nothing ever sleeps. All identifiers are dummies.
//!
//! The question throughout: can authority be obtained, kept or reused by any
//! route other than a current, engine-minted, unexpired, enforceable proof?

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use aigentry_runtime::policy::{
    verify_enforcement, Action, Capability, Decision, Denial, EnforcementBootstrap,
    EnforcementMode, EnforcementVerifier, Grant, Lifetime, MonotonicClock, Platform, PolicyEngine,
    Request, Scope, VerifierId,
};

const VERIFIER: &str = "synthetic-probe";
const OTHER_VERIFIER: &str = "not-trusted";
const ROOT: &str = "/scratch/strict";
const FILE: &str = "/scratch/strict/a.txt";

fn verifier_id() -> VerifierId {
    VerifierId(VERIFIER.to_string())
}

fn scope() -> Scope {
    Scope::new("task-strict", "tester", "sid-strict", "attempt-strict")
}

fn other_scope() -> Scope {
    Scope::new("task-strict", "tester", "sid-strict", "attempt-other")
}

/// A handle so the test can advance the same clock the engine holds.
#[derive(Clone)]
struct ClockHandle(Arc<AtomicU64>);

impl ClockHandle {
    fn new() -> Self {
        Self(Arc::new(AtomicU64::new(1_000)))
    }
    fn advance(&self, ms: u64) {
        self.0.fetch_add(ms, Ordering::SeqCst);
    }
    fn rewind(&self, ms: u64) {
        self.0.fetch_sub(ms, Ordering::SeqCst);
    }
}

impl MonotonicClock for ClockHandle {
    fn now_ms(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }
}

/// A synthetic prober the engine can own while the test still watches it.
///
/// Cloning shares the counter, the answer and the claimed id, so the test keeps
/// a handle after `Box`ing a clone into the bootstrap. The mutable id is what
/// makes the shape-shifting case expressible at all.
#[derive(Clone)]
struct CountingVerifier {
    id: Arc<Mutex<VerifierId>>,
    confined: Arc<Mutex<BTreeSet<Capability>>>,
    probes: Arc<AtomicU32>,
    /// Optional clock to advance *during* the probe, modelling a probe that
    /// itself outlasted the lifetime it was issued under.
    stall: Option<(ClockHandle, u64)>,
}

impl CountingVerifier {
    fn new(id: &str, confined: &[Capability]) -> Self {
        Self {
            id: Arc::new(Mutex::new(VerifierId(id.to_string()))),
            confined: Arc::new(Mutex::new(confined.iter().copied().collect())),
            probes: Arc::new(AtomicU32::new(0)),
            stall: None,
        }
    }

    fn stalling(id: &str, confined: &[Capability], clock: ClockHandle, by: u64) -> Self {
        let mut v = Self::new(id, confined);
        v.stall = Some((clock, by));
        v
    }

    fn probes(&self) -> u32 {
        self.probes.load(Ordering::SeqCst)
    }

    /// Make the prober claim a different id from now on.
    fn become_called(&self, id: &str) {
        *self.id.lock().unwrap() = VerifierId(id.to_string());
    }

    /// Make the prober stop confining anything from now on.
    fn confine_nothing(&self) {
        self.confined.lock().unwrap().clear();
    }
}

impl EnforcementVerifier for CountingVerifier {
    fn id(&self) -> VerifierId {
        self.id.lock().unwrap().clone()
    }

    fn probe(&self, _scope: &Scope, _platform: Platform) -> BTreeSet<Capability> {
        self.probes.fetch_add(1, Ordering::SeqCst);
        if let Some((clock, by)) = &self.stall {
            clock.advance(*by); // no sleeping: time is injected
        }
        self.confined.lock().unwrap().clone()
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

const SECOND: u64 = 1_000;

fn lifetime(ms: u64) -> Lifetime {
    Lifetime::from_millis(ms).expect("a positive lifetime")
}

/// The bootstrap ceiling used wherever the ceiling itself is not under test.
/// Generous, so a test that cares about a per-probe lifetime is never silently
/// measuring the ceiling instead.
const CEILING: u64 = 10 * 60 * SECOND;

/// An engine with a caller-movable clock, one declared scope, and `v` installed
/// as the engine-owned prober. The prober can no longer be chosen per call, so
/// every test states its adversary at bootstrap instead.
fn engine_with(clock: &ClockHandle, v: &CountingVerifier, ceiling_ms: u64) -> PolicyEngine {
    let mut e = PolicyEngine::with_enforcement(
        Platform::Darwin,
        [verifier_id()],
        Box::new(clock.clone()),
        EnforcementBootstrap::new(Box::new(v.clone()), lifetime(ceiling_ms)),
    );
    assert!(e.declare(scope(), read_grant()).accepted());
    e
}

/// The common case: a trusted prober that confines filesystem reads.
fn engine(clock: &ClockHandle) -> (PolicyEngine, CountingVerifier) {
    let v = CountingVerifier::new(VERIFIER, &[Capability::FilesystemRead]);
    let e = engine_with(clock, &v, CEILING);
    (e, v)
}

// ── positive control: the strict path works ─────────────────────────────────

#[test]
fn control_an_engine_minted_proof_authorises_exactly_one_action() {
    let clock = ClockHandle::new();
    let (mut e, v) = engine(&clock);

    let receipt = e
        .probe_enforcement(&scope(), lifetime(60 * SECOND))
        .expect("a trusted bootstrap on a declared scope installs enforceable evidence");
    assert_eq!(v.probes(), 1, "the engine probed exactly once");
    assert_eq!(receipt.scope(), &scope());
    assert!(receipt.capabilities().contains(&Capability::FilesystemRead));

    let permit = match e.evaluate(&read_request(scope())) {
        Decision::Allow(p) => p,
        other => panic!("expected a permit, got {other:?}"),
    };
    e.consume(&permit).expect("a current permit spends");
    assert_eq!(
        e.consume(&permit),
        Err(Denial::PermitAlreadyUsed),
        "and spends exactly once"
    );
}

// ── trust ───────────────────────────────────────────────────────────────────

#[test]
fn an_untrusted_verifier_is_never_even_consulted() {
    let clock = ClockHandle::new();
    // The hostile prober can no longer be handed in per call, so it is
    // bootstrapped: the strongest position the new surface still allows it.
    // Its id is NOT in the trusted set the engine was built with.
    let v = CountingVerifier::new(OTHER_VERIFIER, &[Capability::FilesystemRead]);
    let mut e = engine_with(&clock, &v, CEILING);

    // RED, and deliberately not relaxed. `probe_enforcement` (policy.rs:1190+)
    // compares `bootstrap.verifier.id()` against `bootstrap.pinned_id` — the
    // prober's own claim against a copy of that same claim — and never consults
    // `self.trusted`. The only `self.trusted` check in the module is at
    // policy.rs:699, on the legacy `accept_enforcement` path. So an engine told
    // to trust one id will mint enforceable authority from a bootstrap prober
    // claiming any other, while `W4bApi.md` and the doc comment on this very
    // method both state the verifier is checked for trust before probing.
    assert_eq!(
        e.probe_enforcement(&scope(), lifetime(60 * SECOND)),
        Err(Denial::EnforcementUnverified),
        "a prober outside the trusted set must not mint enforceable evidence"
    );
    assert_eq!(
        v.probes(),
        0,
        "an untrusted answer is not evidence, so it must not be asked for"
    );
    assert!(matches!(
        e.evaluate(&read_request(scope())),
        Decision::Deny(_)
    ));
}

#[test]
fn a_probe_that_finds_nothing_confined_installs_nothing() {
    let clock = ClockHandle::new();
    let v = CountingVerifier::new(VERIFIER, &[]);
    let mut e = engine_with(&clock, &v, CEILING);

    assert_eq!(
        e.probe_enforcement(&scope(), lifetime(60 * SECOND)),
        Err(Denial::EnforcementUnverified)
    );
    assert_eq!(v.probes(), 1, "it was asked");
    assert!(matches!(
        e.evaluate(&read_request(scope())),
        Decision::Deny(_)
    ));
}

// ── scope binding ───────────────────────────────────────────────────────────

#[test]
fn evidence_for_one_scope_grants_nothing_to_another() {
    let clock = ClockHandle::new();
    let (mut e, _v) = engine(&clock);
    assert!(e.declare(other_scope(), read_grant()).accepted());
    e.probe_enforcement(&scope(), lifetime(60 * SECOND))
        .expect("ours installs");

    // The neighbour is declared but never probed, so it has no evidence.
    match e.evaluate(&read_request(other_scope())) {
        Decision::Deny(_) => {}
        other => panic!("a scope with no evidence of its own must be denied, got {other:?}"),
    }
}

#[test]
fn an_undeclared_scope_is_refused_before_probing() {
    let clock = ClockHandle::new();
    let v = CountingVerifier::new(VERIFIER, &[Capability::FilesystemRead]);
    let mut e = PolicyEngine::with_enforcement(
        Platform::Darwin,
        [verifier_id()],
        Box::new(clock.clone()),
        EnforcementBootstrap::new(Box::new(v.clone()), lifetime(CEILING)),
    );
    assert_eq!(
        e.probe_enforcement(&scope(), lifetime(60 * SECOND)),
        Err(Denial::UnknownScope)
    );
    assert_eq!(
        v.probes(),
        0,
        "an unknown scope is refused before any probe"
    );
}

// ── injected expiry ─────────────────────────────────────────────────────────

#[test]
fn a_probe_that_outlasts_its_own_lifetime_is_not_installed() {
    let clock = ClockHandle::new();
    // The probe itself burns 5 s while holding a 1 s lifetime: the evidence is
    // already stale by the time it would be installed.
    let v = CountingVerifier::stalling(
        VERIFIER,
        &[Capability::FilesystemRead],
        clock.clone(),
        5 * SECOND,
    );
    let mut e = engine_with(&clock, &v, CEILING);

    assert_eq!(
        e.probe_enforcement(&scope(), lifetime(SECOND)),
        Err(Denial::EnforcementExpired),
        "stale evidence must not be installed at all"
    );
    assert_eq!(v.probes(), 1, "it did run");
    match e.evaluate(&read_request(scope())) {
        Decision::Deny(_) => {}
        other => panic!("nothing was installed, so nothing is authorised: {other:?}"),
    }
}

#[test]
fn expiry_after_issue_stops_the_permit_at_consume() {
    let clock = ClockHandle::new();
    let (mut e, _v) = engine(&clock);
    e.probe_enforcement(&scope(), lifetime(10 * SECOND))
        .expect("install");

    let permit = match e.evaluate(&read_request(scope())) {
        Decision::Allow(p) => p,
        other => panic!("expected a permit, got {other:?}"),
    };

    // The permit was valid when issued. Time passes past the lifetime before it
    // is spent: holding a permit is not holding authority.
    clock.advance(11 * SECOND);
    assert_eq!(
        e.consume(&permit),
        Err(Denial::EnforcementExpired),
        "an expired scope must not honour a permit issued while it was live"
    );
}

#[test]
fn expiry_also_stops_a_new_evaluation() {
    let clock = ClockHandle::new();
    let (mut e, _v) = engine(&clock);
    e.probe_enforcement(&scope(), lifetime(10 * SECOND))
        .expect("install");
    clock.advance(10 * SECOND); // `>=` is the documented boundary

    match e.evaluate(&read_request(scope())) {
        Decision::Deny(Denial::EnforcementExpired) => {}
        other => panic!("expected EnforcementExpired at the boundary, got {other:?}"),
    }
}

#[test]
fn a_fresh_probe_restores_authority_after_expiry() {
    let clock = ClockHandle::new();
    let (mut e, v) = engine(&clock);
    e.probe_enforcement(&scope(), lifetime(10 * SECOND))
        .expect("install");
    clock.advance(11 * SECOND);
    assert!(matches!(
        e.evaluate(&read_request(scope())),
        Decision::Deny(_)
    ));

    // The positive control for expiry: a genuinely new probe re-arms the scope,
    // so expiry is a bound on evidence, not a one-way kill.
    e.probe_enforcement(&scope(), lifetime(10 * SECOND))
        .expect("a fresh probe re-arms");
    assert_eq!(v.probes(), 2);
    let permit = match e.evaluate(&read_request(scope())) {
        Decision::Allow(p) => p,
        other => panic!("expected a permit after re-arming, got {other:?}"),
    };
    e.consume(&permit).expect("and it spends");
}

// ── grant replacement and downgrade ──────────────────────────────────────────

#[test]
fn replacing_the_grant_supersedes_authority_issued_under_the_old_one() {
    let clock = ClockHandle::new();
    let (mut e, _v) = engine(&clock);
    e.probe_enforcement(&scope(), lifetime(60 * SECOND))
        .expect("install");
    let permit = match e.evaluate(&read_request(scope())) {
        Decision::Allow(p) => p,
        other => panic!("expected a permit, got {other:?}"),
    };

    // The same grant, re-declared: the declaration generation moves, so the
    // permit is from a superseded authority even though nothing was withdrawn
    // and the evidence has not expired.
    assert!(e.declare(scope(), read_grant()).accepted());

    // Measured on W4b and re-measured here: the refusal is
    // `EnforcementUnverified`, not `AuthoritySuperseded` as I first expected.
    // Re-declaration moves the generation, which *revokes the evidence*
    // (`enforcement_mode` → `None`), so the enforcement gate fires before the
    // generation gate ever sees the permit. Both are fail-closed; the assertion
    // stays pinned to the exact variant the engine really returns rather than
    // widened to accept either.
    assert_eq!(
        e.consume(&permit),
        Err(Denial::EnforcementUnverified),
        "a permit must not survive a re-declaration of its grant"
    );
    // The security property, checked independently of which variant names it:
    assert_eq!(
        e.enforcement_mode(&scope()),
        None,
        "re-declaring revokes the scope's evidence outright"
    );
    assert!(
        e.strict(&scope()).is_none(),
        "and leaves no strict caller behind"
    );
    match e.evaluate(&read_request(scope())) {
        Decision::Deny(_) => {}
        other => panic!("a re-declared scope issues nothing until re-probed: {other:?}"),
    }
    // Positive control: a fresh probe re-arms, so this is revocation, not a kill.
    e.probe_enforcement(&scope(), lifetime(60 * SECOND))
        .expect("a fresh probe re-arms the re-declared scope");
    let fresh = match e.evaluate(&read_request(scope())) {
        Decision::Allow(p) => p,
        other => panic!("expected a permit after re-probing, got {other:?}"),
    };
    e.consume(&fresh).expect("and the new permit spends");
}

#[test]
fn legacy_caller_supplied_evidence_is_diagnostic_and_grants_nothing_strict() {
    let clock = ClockHandle::new();
    let (mut e, v) = engine(&clock);

    // The old route: a proof minted OUTSIDE the engine by the free function and
    // handed in. It is accepted, but only as diagnostic evidence.
    let proof = verify_enforcement(&v, &scope(), Platform::Darwin).expect("mint");
    e.accept_enforcement(proof)
        .expect("legacy evidence is still accepted");

    // Strict callers must not be satisfied by it: this is the origin property —
    // evidence the engine did not mint carries no enforceable authority.
    //
    // Measured, and stronger than I first assumed: `strict()` does not hand back
    // a caller that then denies, it refuses to exist at all (`None`). I had
    // expected `Deny(EnforcementNotEnforceable)`; the real contract is tighter,
    // so the assertion is tightened to match rather than loosened.
    assert_eq!(
        e.enforcement_mode(&scope()),
        Some(EnforcementMode::Diagnostic),
        "caller-supplied evidence is recorded, but only as diagnostic"
    );
    assert!(
        e.strict(&scope()).is_none(),
        "diagnostic evidence must not yield a strict caller at all"
    );
}

#[test]
fn legacy_evidence_cannot_be_installed_twice_or_downgrade_a_live_probe() {
    let clock = ClockHandle::new();
    let (mut e, v) = engine(&clock);

    // Engine-owned, enforceable evidence first.
    e.probe_enforcement(&scope(), lifetime(60 * SECOND))
        .expect("install");

    // A caller then tries to hand in its own proof for the same scope. Whatever
    // the answer, it must not turn enforceable authority into diagnostic.
    let legacy = verify_enforcement(&v, &scope(), Platform::Darwin).expect("mint");
    let _ = e.accept_enforcement(legacy);

    assert_eq!(
        e.enforcement_mode(&scope()),
        Some(EnforcementMode::Enforceable),
        "a caller's own proof must not downgrade engine-owned evidence"
    );
    let permit = {
        let mut strict = e
            .strict(&scope())
            .expect("the engine-owned evidence must still be enforceable");
        match strict.evaluate(&read_request(scope())) {
            Decision::Allow(p) => p,
            other => panic!("expected a permit from the strict caller, got {other:?}"),
        }
    };
    e.consume(&permit).expect("and still spends");
}

// ── new in the bootstrapped era ──────────────────────────────────────────────

#[test]
fn an_engine_without_a_bootstrap_has_no_enforceable_path_at_all() {
    let clock = ClockHandle::new();
    let mut e =
        PolicyEngine::with_clock(Platform::Darwin, [verifier_id()], Box::new(clock.clone()));
    assert!(e.declare(scope(), read_grant()).accepted());

    assert_eq!(
        e.probe_enforcement(&scope(), lifetime(60 * SECOND)),
        Err(Denial::EnforcementNotBootstrapped),
        "no bootstrap means no prober the engine owns, so no enforceable route"
    );
    assert_eq!(e.enforcement_mode(&scope()), None);
    assert!(e.strict(&scope()).is_none());
}

#[test]
fn a_prober_that_changes_its_id_between_calls_installs_nothing() {
    let clock = ClockHandle::new();
    let (mut e, v) = engine(&clock);
    e.probe_enforcement(&scope(), lifetime(60 * SECOND))
        .expect("the first probe, under the pinned id, installs");

    // The shape-shifter from W4bApi §1-2: the owned object stays the same, but
    // it starts answering a different id. The pin is on the id recorded at
    // bootstrap, so this must be refused — and must not keep the old evidence.
    v.become_called(OTHER_VERIFIER);
    assert_eq!(
        e.probe_enforcement(&scope(), lifetime(60 * SECOND)),
        Err(Denial::EnforcementUnverified),
        "a prober that renames itself is not the prober that was bootstrapped"
    );
    assert_eq!(
        e.enforcement_mode(&scope()),
        None,
        "and the refused renewal does not leave the old evidence standing"
    );
    assert!(matches!(
        e.evaluate(&read_request(scope())),
        Decision::Deny(_)
    ));
}

#[test]
fn a_per_probe_lifetime_is_narrowed_to_the_bootstrap_ceiling() {
    let clock = ClockHandle::new();
    let v = CountingVerifier::new(VERIFIER, &[Capability::FilesystemRead]);
    // Ceiling 5 s; the caller asks for an hour.
    let mut e = engine_with(&clock, &v, 5 * SECOND);
    e.probe_enforcement(&scope(), lifetime(3_600 * SECOND))
        .expect("the ask is narrowed, not refused");

    // Just inside the ceiling the evidence is live.
    clock.advance(4 * SECOND);
    assert!(matches!(
        e.evaluate(&read_request(scope())),
        Decision::Allow(_)
    ));
    // Past the ceiling it is gone, even though the caller asked for an hour.
    clock.advance(SECOND);
    match e.evaluate(&read_request(scope())) {
        Decision::Deny(Denial::EnforcementExpired) => {}
        other => panic!("the ceiling must bound the ask, got {other:?}"),
    }
}

#[test]
fn a_zero_lifetime_is_still_refused() {
    // Measured: `from_millis` returns `Result<_, Denial>`, so the refusal names
    // itself. Asserting the exact variant rather than just "not constructible".
    assert_eq!(
        Lifetime::from_millis(0),
        Err(Denial::InvalidLifetime),
        "zero is not a lifetime any caller can even construct"
    );
}

#[test]
fn a_failed_renewal_retires_the_earlier_evidence_and_revives_no_permit() {
    let clock = ClockHandle::new();
    let (mut e, v) = engine(&clock);
    e.probe_enforcement(&scope(), lifetime(60 * SECOND))
        .expect("install");
    let permit = match e.evaluate(&read_request(scope())) {
        Decision::Allow(p) => p,
        other => panic!("expected a permit, got {other:?}"),
    };

    // W4bApi guarantee 4: renewing with a prober that now confines nothing is
    // not "keep what we had". The old, unexpired evidence must go, and the
    // permit minted under it must not revive.
    v.confine_nothing();
    assert_eq!(
        e.probe_enforcement(&scope(), lifetime(60 * SECOND)),
        Err(Denial::EnforcementUnverified),
        "a renewal that finds nothing confined fails"
    );
    assert_eq!(
        e.enforcement_mode(&scope()),
        None,
        "and drops the evidence it failed to renew"
    );
    assert!(
        e.consume(&permit).is_err(),
        "an outstanding permit must not survive the retirement of its evidence"
    );
    assert!(matches!(
        e.evaluate(&read_request(scope())),
        Decision::Deny(_)
    ));
}

#[test]
fn a_rolled_back_clock_cannot_resurrect_expired_evidence() {
    let clock = ClockHandle::new();
    let (mut e, _v) = engine(&clock);
    e.probe_enforcement(&scope(), lifetime(10 * SECOND))
        .expect("install");

    // Let it expire, and have the engine observe that it has.
    clock.advance(11 * SECOND);
    assert!(matches!(
        e.evaluate(&read_request(scope())),
        Decision::Deny(Denial::EnforcementExpired)
    ));

    // Now wind the clock back inside the old window. The high-water mark means
    // the engine never reads a time earlier than one it has already seen, so
    // the dead evidence must stay dead.
    clock.rewind(11 * SECOND);
    match e.evaluate(&read_request(scope())) {
        Decision::Deny(_) => {}
        other => panic!("a backwards clock must not revive expired evidence: {other:?}"),
    }
}

#[test]
fn the_origin_is_engine_minted_and_not_the_verifier_string() {
    // Two bootstraps built from probers claiming the *same* id must still be
    // distinguishable: the origin is minted, not derived from what the prober
    // says it is called.
    let a = EnforcementBootstrap::new(
        Box::new(CountingVerifier::new(
            VERIFIER,
            &[Capability::FilesystemRead],
        )),
        lifetime(CEILING),
    );
    let b = EnforcementBootstrap::new(
        Box::new(CountingVerifier::new(
            VERIFIER,
            &[Capability::FilesystemRead],
        )),
        lifetime(CEILING),
    );
    assert_ne!(
        a.origin(),
        b.origin(),
        "same claimed id, different bootstrap: the origin must not collide"
    );
    assert_eq!(a.max_lifetime(), lifetime(CEILING));
}
