#![cfg(unix)]
//! Unix-only: it names `writer`, which is `#[cfg(unix)]` in `lib.rs` — it
//! rests on `0700` modes, `uid`, `(dev, ino)` and advisory file locks.
//! Independent acceptance for G05 / C07 / C08 — blockers B1 and B2.
//!
//! Public APIs only: nothing here reaches into a private field, and the modules
//! are consumed exactly as an external caller would consume them.
//!
//! Both Red cases are **behavioural**, not compile-time or environmental: the
//! code builds and runs, and the assertion that fails is about what the module
//! decided. Each is paired with positive controls so a Red can never be the
//! result of a mis-built fixture.
//!
//! No process manipulation, no permission games, no network, and every path is
//! a uniquely named private directory this test created. Nothing outside those
//! directories is removed.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

use aigentry_runtime::policy::{
    verify_enforcement, Action, Capability, Decision, Denial, EnforcementVerifier, Grant, Platform,
    PolicyEngine, Request, Scope, VerifierId,
};
// Transferred gate only (M7 B1): the writer module is `#[cfg(unix)]` in the
// crate, so its import — and the B2 cases below that use it — are gated to
// match. The B1 policy cases stay on every supported platform. No QA body is
// changed by this.
#[cfg(unix)]
use aigentry_runtime::writer::{acquire, Cancel, LeaseError, Purpose};

#[path = "support/scratch.rs"]
mod scratch;

// ── synthetic fixtures ──────────────────────────────────────────────────────

fn verifier_id() -> VerifierId {
    VerifierId("synthetic-probe".to_string())
}

fn scope() -> Scope {
    Scope::new("1384", "tester", "r75rqa-1", "attempt-1")
}

/// A verifier that records how often it was probed and on which platform.
/// It never launches anything: it is a counter, as the module's own docs expect.
struct CountingVerifier {
    probes: AtomicU32,
    grants: BTreeSet<Capability>,
}

impl CountingVerifier {
    fn new(grants: impl IntoIterator<Item = Capability>) -> Self {
        Self {
            probes: AtomicU32::new(0),
            grants: grants.into_iter().collect(),
        }
    }
    fn probes(&self) -> u32 {
        self.probes.load(Ordering::SeqCst)
    }
}

impl EnforcementVerifier for CountingVerifier {
    fn id(&self) -> VerifierId {
        verifier_id()
    }
    fn probe(&self, _scope: &Scope, _platform: Platform) -> BTreeSet<Capability> {
        self.probes.fetch_add(1, Ordering::SeqCst);
        self.grants.clone()
    }
}

fn read_grant(root: &str) -> Grant {
    let mut read_roots = BTreeSet::new();
    read_roots.insert(root.to_string());
    Grant {
        read_roots,
        write_roots: BTreeSet::new(),
        tools: BTreeSet::new(),
        hosts: BTreeSet::new(),
        outbox: None,
    }
}

fn read_request(path: &str) -> Request {
    Request {
        scope: scope(),
        action: Action::Read {
            path: path.to_string(),
        },
        change: None,
        revision: 1,
    }
}

/// The platform this test process is actually running on.
fn host_platform() -> Platform {
    // Named for each target CI builds on. "Anything that is not macOS is
    // Linux" was true while one runner existed; on a Windows runner it
    // claimed Linux, and then `supported()` answered `true` for a host with no
    // modelled enforcement at all (plat1).
    if cfg!(target_os = "macos") {
        Platform::Darwin
    } else if cfg!(target_os = "linux") {
        Platform::Linux
    } else if cfg!(target_os = "windows") {
        Platform::Windows
    } else {
        Platform::Unsupported
    }
}

/// A supported platform that is NOT the host's — the "different supported
/// platform" B1 is about. Both arms are supported, so a refusal can never be
/// mistaken for the unsupported-platform gate.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn other_supported_platform() -> Platform {
    let other = if cfg!(target_os = "macos") {
        Platform::Linux
    } else {
        Platform::Darwin
    };
    assert!(
        other.supported(),
        "the contrasting platform must itself be supported"
    );
    assert!(
        host_platform().supported(),
        "the host platform must be supported"
    );
    assert_ne!(other, host_platform(), "the two platforms must differ");
    other
}

// ── B1 · enforcement evidence must be bound to the engine's platform ─────────

/// **B1 Red.** A proof minted for a *different supported* platform must not
/// satisfy the engine's enforcement gate.
///
/// Today `accept_enforcement` compares the verifier's trust and the scope, but
/// never `proof.platform` against the engine's platform, so foreign evidence is
/// admitted. A seccomp probe is not evidence that Seatbelt confines anything.
///
/// Stable after the fix: any `Err(Denial)` is accepted, so whichever variant the
/// authors choose (a new one or `EnforcementScopeMismatch`) keeps this green.
#[test]
fn b1_foreign_platform_proof_is_refused() {
    let verifier = CountingVerifier::new([Capability::FilesystemRead]);
    let foreign = other_supported_platform();

    let proof = verify_enforcement(&verifier, &scope(), foreign)
        .expect("a supported platform with a confirmed capability must mint a proof");
    assert_eq!(
        verifier.probes(),
        1,
        "the verifier must have been probed exactly once"
    );

    let mut engine = PolicyEngine::new(host_platform(), [verifier_id()]);
    assert!(engine
        .declare(scope(), read_grant("/synthetic/root"))
        .accepted());

    let accepted = engine.accept_enforcement(proof);
    assert!(
        accepted.is_err(),
        "a proof minted for {foreign:?} must not be accepted by a {:?} engine, \
         but accept_enforcement returned {accepted:?}",
        host_platform()
    );
}

/// **B1 Red, second half.** The consequence that makes B1 matter: with the
/// foreign proof admitted, a declared read is actually allowed.
///
/// Asserted separately from acceptance so that a fix which refuses the proof but
/// leaves the decision path wrong (or vice versa) is still caught.
#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn b1_foreign_platform_proof_grants_no_decision() {
    let verifier = CountingVerifier::new([Capability::FilesystemRead]);
    let proof = verify_enforcement(&verifier, &scope(), other_supported_platform())
        .expect("proof precondition");

    let mut engine = PolicyEngine::new(host_platform(), [verifier_id()]);
    assert!(engine
        .declare(scope(), read_grant("/synthetic/root"))
        .accepted());
    let _ = engine.accept_enforcement(proof); // outcome asserted by the test above

    match engine.evaluate(&read_request("/synthetic/root/file.txt")) {
        Decision::Allow(_) => panic!(
            "a declared read was allowed on {:?} using evidence minted for another platform",
            host_platform()
        ),
        Decision::Deny(denial) => {
            // Fails closed, which is the required direction. The variant is the
            // authors' choice, but it must be an enforcement-related refusal —
            // not, say, UnknownScope, which would mean the fixture went wrong.
            assert!(
                matches!(
                    denial,
                    Denial::EnforcementUnverified
                        | Denial::EnforcementScopeMismatch
                        | Denial::PlatformUnsupported
                ),
                "the refusal must be about enforcement evidence, got {denial:?}"
            );
        }
        Decision::AwaitingApproval(_) => {
            panic!("a read needs no consent; AwaitingApproval is the wrong outcome")
        }
    }
}

/// **Positive control for B1.** The identical flow with a host-platform proof
/// must allow the read. This is what proves the Red above is about the platform
/// binding and not a broken fixture, an unsupported platform or a bad grant.
#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn b1_control_host_platform_proof_allows_declared_read() {
    let verifier = CountingVerifier::new([Capability::FilesystemRead]);
    let proof = verify_enforcement(&verifier, &scope(), host_platform())
        .expect("the host platform must mint a proof");

    let mut engine = PolicyEngine::new(host_platform(), [verifier_id()]);
    assert!(engine
        .declare(scope(), read_grant("/synthetic/root"))
        .accepted());
    engine
        .accept_enforcement(proof)
        .expect("a host-platform proof from a trusted verifier must be accepted");

    let permit = match engine.evaluate(&read_request("/synthetic/root/file.txt")) {
        Decision::Allow(permit) => permit,
        other => panic!("the control flow must allow a declared read, got {other:?}"),
    };
    assert_eq!(permit.capability(), Capability::FilesystemRead);
    assert_eq!(permit.target(), "/synthetic/root/file.txt");
    assert_eq!(permit.scope(), &scope());
    engine
        .consume(&permit)
        .expect("a fresh permit must be consumable once");
}

/// **Positive control.** An untrusted verifier is still refused, and an
/// unsupported platform still mints nothing — so B1's fix must not be achieved
/// by weakening either of the gates that already hold.
#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn b1_control_other_enforcement_gates_still_hold() {
    let verifier = CountingVerifier::new([Capability::FilesystemRead]);
    let proof = verify_enforcement(&verifier, &scope(), host_platform()).expect("proof");

    let mut untrusting = PolicyEngine::new(host_platform(), [VerifierId("someone-else".into())]);
    assert!(untrusting
        .declare(scope(), read_grant("/synthetic/root"))
        .accepted());
    assert!(
        untrusting.accept_enforcement(proof).is_err(),
        "a proof from an untrusted verifier id must be refused"
    );

    let quiet = CountingVerifier::new([]);
    assert!(
        verify_enforcement(&quiet, &scope(), host_platform()).is_none(),
        "a verifier that confirms nothing must mint no proof"
    );
    assert_eq!(
        quiet.probes(),
        1,
        "the verifier is consulted on a supported platform"
    );

    let unsupported = CountingVerifier::new([Capability::FilesystemRead]);
    assert!(
        verify_enforcement(&unsupported, &scope(), Platform::Unsupported).is_none(),
        "an unsupported platform must mint no proof"
    );
    assert_eq!(
        unsupported.probes(),
        0,
        "an unsupported platform must not even consult the verifier"
    );
}

// ── B2 · a post-publication ownership loss is not a plain failure ────────────

/// A uniquely named private store directory under this process's temp dir.
/// Only directories created here are ever removed, and only by `Scratch::drop`.
#[cfg(unix)]
struct Scratch {
    root: PathBuf,
}

#[cfg(unix)]
impl Scratch {
    fn new(tag: &str) -> Self {
        static SEQ: AtomicU32 = AtomicU32::new(0);
        let n = SEQ.fetch_add(1, Ordering::SeqCst);
        // Already canonical when it is handed over: on macOS the system temp
        // directory is reached through `/var`, a symlink to `/private/var`,
        // and `acquire` refuses a store path that is not its own canonical
        // form. The helper still creates the directory in one shot, so a
        // collision is an error and never a silent reuse of someone else's.
        let root =
            scratch::scratch_root(&format!("aigentry-m2-{}-{}-{}", tag, std::process::id(), n));
        set_owner_only(&root);
        Self { root }
    }
    fn path(&self) -> &Path {
        &self.root
    }
}

#[cfg(unix)]
impl Drop for Scratch {
    fn drop(&mut self) {
        // Remove only what this test created.
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[cfg(unix)]
fn set_owner_only(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
        .expect("a private store dir must be settable to 0700");
}

#[cfg(not(unix))]
fn set_owner_only(_path: &Path) {}

/// **B2 Red.** An ownership loss discovered *after* the caller published must be
/// reported as `CommitUncertain`, not as a plain `OwnershipLost`.
///
/// `committed()` runs `assert_owned()` once the write has already gone out, so
/// at that point "did it take effect?" is genuinely unknown. Reporting it as an
/// ownership failure collapses the one distinction G05 insists on keeping.
///
/// The loss is provoked by removing the `.lease` marker **that this test's own
/// acquire created, inside this test's own scratch directory** — no permission
/// change, no process manipulation, nothing outside the scratch root.
#[cfg(unix)]
#[test]
fn b2_post_publish_ownership_loss_is_uncertain_not_failure() {
    let scratch = Scratch::new("b2-red");
    let cancel = Cancel::new();
    let lease = acquire(scratch.path(), Purpose::Write, &cancel)
        .expect("acquiring a fresh private store must succeed");

    // The caller is cleared to publish, and does.
    let permit = lease
        .before_publish()
        .expect("before_publish must succeed while ownership still holds");

    // The write has now notionally landed. Only afterwards does the store go.
    let marker = scratch.path().join(".lease");
    assert!(
        marker.exists(),
        "fixture precondition: the lease marker must exist"
    );
    fs::remove_file(&marker).expect("removing this test's own marker must succeed");

    let outcome = permit.committed();
    assert!(
        outcome.is_err(),
        "a lost store cannot be reported as a clean commit"
    );
    assert_eq!(
        outcome,
        Err(LeaseError::CommitUncertain),
        "a loss found after publication must be CommitUncertain, not a plain failure; \
         got {outcome:?}"
    );
}

/// **B2 Red, second shape.** The same question when the whole store directory is
/// replaced rather than just the marker — `assert_owned` distinguishes these
/// internally, and both arrive after publication, so both must be uncertain.
#[cfg(unix)]
#[test]
fn b2_post_publish_store_replacement_is_uncertain() {
    let scratch = Scratch::new("b2-red-replaced");
    let cancel = Cancel::new();
    let lease = acquire(scratch.path(), Purpose::Write, &cancel).expect("acquire must succeed");
    let permit = lease.before_publish().expect("before_publish must succeed");

    // Replace the directory this test created with a fresh one of the same name.
    fs::remove_dir_all(scratch.path()).expect("removing this test's own dir must succeed");
    fs::create_dir(scratch.path()).expect("recreating this test's own dir must succeed");
    set_owner_only(scratch.path());

    let outcome = permit.committed();
    assert!(
        outcome.is_err(),
        "a replaced store cannot be a clean commit"
    );
    assert_eq!(
        outcome,
        Err(LeaseError::CommitUncertain),
        "a post-publication replacement must be CommitUncertain; got {outcome:?}"
    );
}

/// **Positive control for B2.** The untouched happy path still commits cleanly,
/// so the Red above is about the loss-after-publish path and not about
/// `committed()` being broken in general.
#[cfg(unix)]
#[test]
fn b2_control_undisturbed_publish_commits() {
    let scratch = Scratch::new("b2-control");
    let cancel = Cancel::new();
    let lease = acquire(scratch.path(), Purpose::Write, &cancel).expect("acquire");
    assert_eq!(
        lease.root(),
        scratch.path(),
        "the lease must name the store it took"
    );
    lease.assert_owned().expect("a fresh lease owns its store");

    let permit = lease.before_publish().expect("before_publish");
    permit
        .committed()
        .expect("an undisturbed publish must commit cleanly");
}

/// **Positive control.** A loss found *before* publication is still a plain
/// `OwnershipLost` — the fix must not turn every loss into uncertainty. This is
/// the distinction that keeps `CommitUncertain` meaningful.
#[cfg(unix)]
#[test]
fn b2_control_pre_publish_loss_stays_ownership_lost() {
    let scratch = Scratch::new("b2-control-pre");
    let cancel = Cancel::new();
    let lease = acquire(scratch.path(), Purpose::Write, &cancel).expect("acquire");

    fs::remove_file(scratch.path().join(".lease")).expect("removing our own marker");

    match lease.before_publish() {
        Err(LeaseError::OwnershipLost(_)) => {}
        other => panic!("a loss before publication must stay OwnershipLost, got {other:?}"),
    }
    // And the loss is sticky, as the module documents.
    match lease.assert_owned() {
        Err(LeaseError::OwnershipLost(_)) => {}
        other => panic!("an ownership loss must be sticky, got {other:?}"),
    }
}

/// **Positive control.** `uncertain()` already yields `CommitUncertain` on the
/// explicit route, so the enum variant itself is reachable and comparable. This
/// keeps the B2 assertions honest about *which* path is wrong.
#[cfg(unix)]
#[test]
fn b2_control_explicit_uncertain_route() {
    let scratch = Scratch::new("b2-control-uncertain");
    let cancel = Cancel::new();
    let lease = acquire(scratch.path(), Purpose::Write, &cancel).expect("acquire");
    let permit = lease.before_publish().expect("before_publish");
    assert_eq!(permit.uncertain(), LeaseError::CommitUncertain);
}

/// **Positive control.** Busy stays distinct from both, so the three outcomes
/// `Writer.md` keeps apart are still three.
#[cfg(unix)]
#[test]
fn b2_control_outcomes_remain_distinct() {
    assert_ne!(LeaseError::CommitUncertain, LeaseError::Busy);
    assert_ne!(LeaseError::CommitUncertain, LeaseError::OwnershipLost("x"));
    assert_ne!(LeaseError::Busy, LeaseError::OwnershipLost("x"));
}

/// **Wave23Review (i), pinned in source.** The inner `settle_submission` is
/// private and its send-attempt gate is inside it. Privacy is not observable
/// from a test binary — a `pub(crate)` item is simply invisible here either way
/// — so this reads the declaration, which is the thing that would change.
#[test]
fn host16_the_inner_settle_submission_is_private_and_gated() {
    let src = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/session_client.rs"),
    )
    .expect("session_client.rs is readable");

    assert!(
        src.contains("\n    fn settle_submission(\n"),
        "the inner settle_submission must be private"
    );
    assert!(
        !src.contains("pub(crate) fn settle_submission(\n"),
        "it was pub(crate), which is how an ungated in-crate caller became \
         possible in the first place"
    );

    // And the gate is inside that function rather than around its call site.
    let body = src
        .split_once("\n    fn settle_submission(")
        .expect("the function exists")
        .1
        .split_once("\n    }\n")
        .expect("the function ends")
        .0;
    assert!(
        body.contains("if !sent {"),
        "the send-attempt check must travel with the function: {body}"
    );
    assert!(
        body.contains("Refusal::SubmissionNotSent"),
        "and refuse under its own name: {body}"
    );
    // The fact itself is a parameter, so it can come from the journal rather
    // than from process memory (Host16 (a)). The signature is what says so.
    let signature = src
        .split_once("\n    fn settle_submission(")
        .expect("the function exists")
        .1
        .split_once(") -> Outcome<bool> {")
        .expect("the signature ends")
        .0;
    assert!(
        signature.contains("sent: bool"),
        "the gate's input must be supplied, not read from a client map: \
         {signature}"
    );
}

// ── plat1 · the platforms CI really builds on ───────────────────────────────

/// Every capability the policy models, so a per-platform claim is exhaustive.
fn every_capability() -> [Capability; 7] {
    [
        Capability::FilesystemRead,
        Capability::FilesystemWrite,
        Capability::ProcessTool,
        Capability::ProcessInput,
        Capability::ProcessStop,
        Capability::Egress,
        Capability::Report,
    ]
}

/// What counts as enforceable evidence is stated per platform, by name.
///
/// `13-execution.md` lists MAC-A and LIN-X as targets with OS-level
/// separation to prove ("POSIX 권한·symlink, PTY·프로세스 정리" for Linux,
/// "서명·격리 속성 … 권한 거부" for macOS); WIN-X names only shim, path,
/// locking, ConPTY and preservation checks, none of which is an enforcement
/// boundary, and H07 refuses isolation claimed by environment alone.
#[test]
fn plat1_enforceable_evidence_is_stated_per_platform() {
    for capability in every_capability() {
        assert!(Platform::Darwin.enforces(capability), "{capability:?}");
        assert!(Platform::Linux.enforces(capability), "{capability:?}");
        assert!(!Platform::Windows.enforces(capability), "{capability:?}");
        assert!(
            !Platform::Unsupported.enforces(capability),
            "{capability:?}"
        );
    }
    // Windows is a *known* platform with no modelled enforcement, which is not
    // the same thing as an OS nobody has decided about.
    assert_ne!(Platform::Windows, Platform::Unsupported);
}

/// On Windows a request is refused **by name**, never with the macOS answer
/// and never with a silent allow.
#[test]
fn plat1_windows_answers_by_name_and_allows_nothing() {
    let verifier = CountingVerifier::new([Capability::FilesystemRead]);
    assert!(
        verify_enforcement(&verifier, &scope(), Platform::Windows).is_none(),
        "no enforceable evidence on Windows, so no proof"
    );
    assert_eq!(verifier.probes(), 0, "an unfalsifiable probe is not run");

    let mut engine = PolicyEngine::new(Platform::Windows, [verifier_id()]);
    assert!(engine
        .declare(scope(), read_grant("/synthetic/root"))
        .accepted());
    match engine.evaluate(&read_request("/synthetic/root/file.txt")) {
        Decision::Deny(reason) => assert_eq!(
            reason,
            Denial::EnforcementNotModelledOnPlatform,
            "Windows must answer under its own name"
        ),
        other => panic!("a read on Windows must be denied, got {other:?}"),
    }
}

/// An OS nobody has decided about keeps the old unsupported answer, so the two
/// refusals stay distinguishable.
#[test]
fn plat1_an_undecided_os_keeps_the_unsupported_answer() {
    let mut engine = PolicyEngine::new(Platform::Unsupported, [verifier_id()]);
    assert!(engine
        .declare(scope(), read_grant("/synthetic/root"))
        .accepted());
    match engine.evaluate(&read_request("/synthetic/root/file.txt")) {
        Decision::Deny(reason) => assert_eq!(reason, Denial::PlatformUnsupported),
        other => panic!("expected the unsupported answer, got {other:?}"),
    }
}

/// Evidence minted on macOS is not evidence on Windows.
#[test]
fn plat1_a_darwin_proof_is_not_evidence_on_windows() {
    let verifier = CountingVerifier::new([Capability::FilesystemRead]);
    let proof = verify_enforcement(&verifier, &scope(), Platform::Darwin).expect("proof");
    let mut engine = PolicyEngine::new(Platform::Windows, [verifier_id()]);
    assert!(engine
        .declare(scope(), read_grant("/synthetic/root"))
        .accepted());
    assert!(
        engine.accept_enforcement(proof).is_err(),
        "a Darwin proof must not be accepted by a Windows engine"
    );
}
