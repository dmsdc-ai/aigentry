//! H07 — the isolated acceptance environment: the *decision kernel*.
//!
//! This module decides whether an attempt may run. It does not collect the
//! evidence it judges: it performs no I/O, spawns nothing, binds nothing,
//! reads no environment variable and signals no process. A harness observes
//! the world and states what it actually proved; the kernel is a pure function
//! of that statement. That split is the H07 requirement, and it is also the
//! honest limit of this file — see "what a harness must still prove" in
//! `out/H7.md`.
//!
//! Nothing here carries a path, a host name, a user name or a secret. Evidence
//! is typed, and identifiers are opaque labels chosen by the harness, so no
//! diagnostic this module produces can leak one.

use std::collections::BTreeMap;
use std::collections::BTreeSet;

/// The only shape a harness-chosen identifier may take.
///
/// Test ids, service names and child labels are strings the harness picks, and
/// a string is where a path or a secret would ride into a decision. The
/// alphabet is closed: ASCII letters, digits, hyphen and underscore, 1 to 64
/// characters. A rejected label is never echoed, not even in a `Debug`
/// rendering — which is why `Reason::LabelNotPermitted` carries only a field
/// name, not the value.
#[must_use]
pub fn is_label(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Which harness-chosen field carried something that is not a label.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum LabelField {
    TestId,
    ServiceName,
    OwnedChild,
    ForeignChild,
    Claim,
}

/// How strongly one resource was actually separated.
///
/// The distinction the spec insists on: pointing `HOME` (or any other
/// variable) somewhere else is a *redirection*, not a boundary. Only the OS
/// can keep a second attempt, a real mount or a stray child out.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Separation {
    /// A disposable OS instance or VM, separate kernel-visible identity.
    DisposableOs,
    /// A kernel-enforced sandbox on this host (namespace, jail, container).
    OsSandbox,
    /// Only an environment variable was pointed elsewhere.
    EnvironmentRedirect,
    /// Nothing was shown either way.
    Unproven,
}

impl Separation {
    /// Whether the OS itself enforces the boundary.
    #[must_use]
    pub fn is_os_level(self) -> bool {
        matches!(self, Self::DisposableOs | Self::OsSandbox)
    }
}

/// The resources an attempt must account for, one by one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Resource {
    Home,
    Prefix,
    Cache,
    Binary,
    Ports,
}

/// What the attempt drives. A GUI surface may never rest on a redirection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Surface {
    Cli,
    Gui,
}

/// The target the harness says it ran on. Opaque labels, never a host name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Platform {
    pub os: String,
    pub cpu: String,
}

/// Whether a real mount, credential, auto-login or publish path could be
/// reached from inside the attempt. "Possible" is enough to hold: the spec
/// requires the hold to happen *before* the application starts.
/// One exposure category, tri-state on purpose.
///
/// A boolean cannot tell "we looked and found nothing" from "we never looked",
/// and the second must never read as the first — that was the H7 defect this
/// revision fixes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ExposureState {
    /// Nobody looked. The default, and it holds.
    #[default]
    Unknown,
    /// Looked, and nothing of real use is reachable.
    Clear,
    /// Reachable, or possibly reachable.
    Present,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Exposure {
    pub real_mounts: ExposureState,
    pub credentials: ExposureState,
    pub auto_login: ExposureState,
    pub publish_path: ExposureState,
}

impl Exposure {
    /// Every category examined, and nothing of real use reachable.
    #[must_use]
    pub fn checked_clear() -> Self {
        Self {
            real_mounts: ExposureState::Clear,
            credentials: ExposureState::Clear,
            auto_login: ExposureState::Clear,
            publish_path: ExposureState::Clear,
        }
    }

    /// Each category, in the order the reasons are reported.
    #[must_use]
    pub fn categories(self) -> [(ExposureState, Reason, Reason); 4] {
        [
            (
                self.real_mounts,
                Reason::RealMountExposure,
                Reason::RealMountExposureUnknown,
            ),
            (
                self.credentials,
                Reason::CredentialExposure,
                Reason::CredentialExposureUnknown,
            ),
            (
                self.auto_login,
                Reason::AutoLoginExposure,
                Reason::AutoLoginExposureUnknown,
            ),
            (
                self.publish_path,
                Reason::PublishPathExposure,
                Reason::PublishPathExposureUnknown,
            ),
        ]
    }

    /// Whether anything of real use is known to be reachable. `Unknown` is not
    /// "no": a harness wanting one answer must still handle the hold.
    #[must_use]
    pub fn any_present(self) -> bool {
        self.categories()
            .iter()
            .any(|(state, _, _)| *state == ExposureState::Present)
    }

    /// Whether every category was actually examined.
    #[must_use]
    pub fn fully_examined(self) -> bool {
        self.categories()
            .iter()
            .all(|(state, _, _)| *state != ExposureState::Unknown)
    }
}

/// A pre-existing service, as observed before and after the attempt.
///
/// `pid` is the identity the harness read; the kernel only ever compares it
/// with itself, and never signals anything.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceObservation {
    pub service: String,
    pub pid_before: Option<u32>,
    pub pid_after: Option<u32>,
    pub state_before: String,
    pub state_after: String,
}

impl ServiceObservation {
    /// Whether this really is evidence that the service came back as it was.
    ///
    /// Two absent pids and two empty states are not an identity that matched:
    /// they are two blanks. Evidence must say *what* it saw on both sides.
    fn unchanged(&self) -> bool {
        self.pid_before.is_some()
            && self.pid_before == self.pid_after
            && !self.state_before.trim().is_empty()
            && self.state_before == self.state_after
    }

    /// Whether the harness stated an identity and a state at all.
    fn is_stated(&self) -> bool {
        self.pid_before.is_some()
            && self.pid_after.is_some()
            && !self.state_before.trim().is_empty()
            && !self.state_after.trim().is_empty()
    }
}

/// Evidence that may be absent, with "absent" said out loud.
///
/// An empty list means "I looked and there were none". Not looking is
/// `NotObserved`, and it holds — the module's own rule is that silence never
/// counts as evidence, and a bare `Vec` could not express it.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Observed<T> {
    /// Nobody looked. The default.
    #[default]
    NotObserved,
    /// Looked; this is everything that was there.
    Seen(Vec<T>),
}

impl<T> Observed<T> {
    /// Looked, and there was nothing.
    #[must_use]
    pub fn none_seen() -> Self {
        Self::Seen(Vec::new())
    }

    /// What was seen, or nothing at all when nobody looked.
    #[must_use]
    pub fn items(&self) -> &[T] {
        match self {
            Self::NotObserved => &[],
            Self::Seen(items) => items,
        }
    }

    #[must_use]
    pub fn was_observed(&self) -> bool {
        matches!(self, Self::Seen(_))
    }
}

/// The ports an attempt asked for, and what the harness found occupied.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortPlan {
    /// Ports the attempt intends to bind.
    pub requested: Vec<u16>,
    /// Ports already in use by something else, pre-existing services included.
    pub occupied: Vec<u16>,
    /// The inclusive range the attempt is permitted to reselect within.
    pub permitted: (u16, u16),
    /// How the port space itself is separated: a private network namespace or
    /// a VM makes a clash on this host irrelevant.
    pub separation: Separation,
}

/// The children the attempt accounts for. Ownership is the harness's claim;
/// the kernel's job is to make sure nothing else is ever touched.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Children {
    /// Processes this attempt started and may reclaim.
    pub owned: Vec<String>,
    /// Processes seen inside the environment that the attempt did not start.
    /// `NotObserved` means nobody enumerated them, and that holds.
    pub foreign: Observed<String>,
}

/// One attempt's full evidence. Opaque labels only — no path, no secret.
#[derive(Debug, Clone)]
pub struct Attempt {
    pub test_id: String,
    pub platform: Platform,
    pub surface: Surface,
    /// What was proven for each resource. A resource with no entry is
    /// `Unproven`; silence never counts as evidence.
    pub separation: BTreeMap<Resource, Separation>,
    pub ports: PortPlan,
    pub exposure: Exposure,
    /// Pre-existing services the attempt ran alongside. `NotObserved` means
    /// nobody checked what was already running, and that holds.
    pub services: Observed<ServiceObservation>,
    /// Services and stores this attempt holds, for cross-attempt checking.
    pub claims: BTreeSet<String>,
    pub children: Children,
}

/// Why an attempt is not adopted. A closed vocabulary: a reason carries a
/// kind and, at most, a resource or a port number — never free text.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum Reason {
    /// The resource was only redirected by an environment variable.
    EnvironmentRedirectionOnly(Resource),
    /// Nothing was proven about the resource at all.
    SeparationUnproven(Resource),
    /// A GUI surface rested on a redirection rather than on the OS.
    GuiRequiresOsSeparation,
    /// A real mount, credential, auto-login or publish path was reachable.
    RealMountExposure,
    CredentialExposure,
    AutoLoginExposure,
    PublishPathExposure,
    /// Nobody established whether that exposure exists. Not a clearance.
    RealMountExposureUnknown,
    CredentialExposureUnknown,
    AutoLoginExposureUnknown,
    PublishPathExposureUnknown,
    /// Nobody checked what was already running on this host.
    PreExistingServicesNotObserved,
    /// A service observation stated no identity or no state on one side.
    PreExistingServiceEvidenceIncomplete,
    /// Nobody enumerated the processes inside the environment.
    ForeignChildrenNotObserved,
    /// Cross-attempt sharing was not decided, because no ledger was consulted.
    SharingUndecided,
    /// A harness-chosen label was not a label. Only the field is named: the
    /// offending value is deliberately absent, since echoing it is exactly the
    /// leak this rule prevents. Always a refusal — a malformed declaration can
    /// never be completed into an adoption.
    LabelNotPermitted(LabelField),
    /// A requested port is already in use on this host.
    PortOccupied(u16),
    /// A requested port lies outside the permitted range.
    PortOutsidePermittedRange(u16),
    /// A pre-existing service did not come back with the same identity.
    PreExistingServiceDisturbed,
    /// A process inside the environment was not started by this attempt.
    ForeignChildPresent,
    /// Another live attempt already holds this service or store.
    ResourceAlreadyAssigned,
    /// The target OS or CPU was not stated.
    PlatformUnstated,
}

/// What the attempt may bind instead, when a port is occupied.
///
/// A reselection is an instruction to the attempt, never to the occupant: the
/// existing service is not stopped, asked to move, or signalled in any way.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reselection {
    /// The inclusive range to pick from.
    pub permitted: (u16, u16),
    /// Ports inside that range that must not be picked.
    pub excluding: Vec<u16>,
    /// Stated for the avoidance of doubt, and asserted by the tests.
    pub stop_existing_service: bool,
}

/// The kernel's answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// The environment is dedicated and may be used.
    Adopt,
    /// Not now, for these reasons; a reselection is offered when the only
    /// obstacle is a port clash. Nothing has been started.
    Hold {
        reasons: Vec<Reason>,
        reselect_ports: Option<Reselection>,
    },
    /// This combination may not run at all in this shape.
    Refused { reasons: Vec<Reason> },
}

impl Decision {
    #[must_use]
    pub fn is_adopt(&self) -> bool {
        matches!(self, Self::Adopt)
    }

    /// The reasons given, in a stable order. Empty for `Adopt`.
    #[must_use]
    pub fn reasons(&self) -> &[Reason] {
        match self {
            Self::Adopt => &[],
            Self::Hold { reasons, .. } | Self::Refused { reasons } => reasons,
        }
    }
}

/// The resources that must each carry OS-level proof.
const GUARDED: [Resource; 4] = [
    Resource::Home,
    Resource::Prefix,
    Resource::Cache,
    Resource::Binary,
];

/// Judge one attempt without a ledger.
///
/// Pure: no I/O, no spawn, no environment read, no signal.
///
/// The cross-attempt rule cannot be decided without one, so an attempt that
/// claims anything is **held** here rather than adopted: the convenience entry
/// may not quietly skip the rule a careless harness would reach for it to
/// enforce. An attempt that claims nothing is unaffected.
#[must_use]
pub fn decide(attempt: &Attempt) -> Decision {
    let decision = decide_with(attempt, &Ledger::new());
    if attempt.claims.is_empty() {
        return decision;
    }
    match decision {
        Decision::Adopt => Decision::Hold {
            reasons: vec![Reason::SharingUndecided],
            reselect_ports: None,
        },
        Decision::Hold {
            mut reasons,
            reselect_ports,
        } => {
            reasons.push(Reason::SharingUndecided);
            reasons.sort();
            reasons.dedup();
            Decision::Hold {
                reasons,
                reselect_ports,
            }
        }
        refused => refused,
    }
}

/// Judge one attempt against the attempts already holding resources.
#[must_use]
pub fn decide_with(attempt: &Attempt, ledger: &Ledger) -> Decision {
    let mut refuse: Vec<Reason> = Vec::new();
    let mut hold: Vec<Reason> = Vec::new();

    if attempt.platform.os.trim().is_empty() || attempt.platform.cpu.trim().is_empty() {
        refuse.push(Reason::PlatformUnstated);
    }

    // 0. Every harness-chosen label, before anything else is considered. A
    //    malformed label is a refusal, never a hold: there is no further
    //    evidence that could turn it into an adoption.
    if !is_label(&attempt.test_id) {
        refuse.push(Reason::LabelNotPermitted(LabelField::TestId));
    }
    for service in attempt.services.items() {
        if !is_label(&service.service) {
            refuse.push(Reason::LabelNotPermitted(LabelField::ServiceName));
        }
    }
    for child in &attempt.children.owned {
        if !is_label(child) {
            refuse.push(Reason::LabelNotPermitted(LabelField::OwnedChild));
        }
    }
    for child in attempt.children.foreign.items() {
        if !is_label(child) {
            refuse.push(Reason::LabelNotPermitted(LabelField::ForeignChild));
        }
    }
    for claim in &attempt.claims {
        if !is_label(claim) {
            refuse.push(Reason::LabelNotPermitted(LabelField::Claim));
        }
    }

    // 1. Separation. A redirection is refused outright, because no later
    //    evidence can turn it into a boundary; silence is held, because the
    //    harness can still go and prove it.
    for resource in GUARDED {
        match proven(attempt, resource) {
            Separation::EnvironmentRedirect => {
                refuse.push(Reason::EnvironmentRedirectionOnly(resource));
            }
            Separation::Unproven => hold.push(Reason::SeparationUnproven(resource)),
            Separation::DisposableOs | Separation::OsSandbox => {}
        }
    }
    if attempt.surface == Surface::Gui && !GUARDED.iter().all(|r| proven(attempt, *r).is_os_level())
    {
        refuse.push(Reason::GuiRequiresOsSeparation);
    }

    // 2. Exposure, decided before anything is started. An unexamined category
    //    holds on its own reason: not looking is not a clearance.
    for (state, present, unknown) in attempt.exposure.categories() {
        match state {
            ExposureState::Present => hold.push(present),
            ExposureState::Unknown => hold.push(unknown),
            ExposureState::Clear => {}
        }
    }

    // 3. Two attempts never share one service or store.
    if attempt.claims.iter().any(|claim| {
        ledger
            .holder(claim)
            .is_some_and(|who| who != attempt.test_id)
    }) {
        refuse.push(Reason::ResourceAlreadyAssigned);
    }

    // 4. The pre-existing services must come back as they were, and nothing
    //    unowned may be running inside the environment.
    //    Not having looked at either is a hold, not a pass.
    if attempt.services.was_observed() {
        for service in attempt.services.items() {
            if !service.is_stated() {
                hold.push(Reason::PreExistingServiceEvidenceIncomplete);
            } else if !service.unchanged() {
                refuse.push(Reason::PreExistingServiceDisturbed);
            }
        }
    } else {
        hold.push(Reason::PreExistingServicesNotObserved);
    }
    if attempt.children.foreign.was_observed() {
        if !attempt.children.foreign.items().is_empty() {
            refuse.push(Reason::ForeignChildPresent);
        }
    } else {
        hold.push(Reason::ForeignChildrenNotObserved);
    }

    // 5. Ports. A clash is the attempt's problem to solve by moving.
    //
    //    A `Resource::Ports` entry in the separation map is judged here rather
    //    than ignored: a stated environment redirection for the port space is
    //    refused like any other, and the weaker of the two statements decides
    //    whether a host occupant is reachable at all.
    let stated_ports = attempt.separation.get(&Resource::Ports).copied();
    if stated_ports == Some(Separation::EnvironmentRedirect) {
        refuse.push(Reason::EnvironmentRedirectionOnly(Resource::Ports));
    }
    let effective_ports = PortPlan {
        separation: match stated_ports {
            // `max` on this ordering is the *weaker* claim: DisposableOs is
            // first and Unproven last, so a weak statement never gets stronger.
            Some(stated) => stated.max(attempt.ports.separation),
            None => attempt.ports.separation,
        },
        ..attempt.ports.clone()
    };
    let (port_reasons, reselect) = judge_ports(&effective_ports);
    hold.extend(port_reasons);

    if !refuse.is_empty() {
        refuse.sort();
        refuse.dedup();
        return Decision::Refused { reasons: refuse };
    }
    if hold.is_empty() {
        return Decision::Adopt;
    }
    hold.sort();
    hold.dedup();
    Decision::Hold {
        reasons: hold,
        reselect_ports: reselect,
    }
}

/// What was proven for one resource. A missing entry is never a pass.
fn proven(attempt: &Attempt, resource: Resource) -> Separation {
    attempt
        .separation
        .get(&resource)
        .copied()
        .unwrap_or(Separation::Unproven)
}

/// Port clashes, and what the attempt may do about them.
///
/// Inside an OS-level port space (a VM or a private network namespace) a
/// host-side occupant is simply not reachable, so it is not a clash at all.
fn judge_ports(plan: &PortPlan) -> (Vec<Reason>, Option<Reselection>) {
    let mut reasons = Vec::new();
    let (low, high) = plan.permitted;
    for &port in &plan.requested {
        if port < low || port > high {
            reasons.push(Reason::PortOutsidePermittedRange(port));
        }
        if !plan.separation.is_os_level() && plan.occupied.contains(&port) {
            reasons.push(Reason::PortOccupied(port));
        }
    }
    if reasons.is_empty() {
        return (reasons, None);
    }
    let mut excluding: Vec<u16> = plan
        .occupied
        .iter()
        .copied()
        .filter(|p| *p >= low && *p <= high)
        .collect();
    excluding.sort_unstable();
    excluding.dedup();
    (
        reasons,
        Some(Reselection {
            permitted: plan.permitted,
            excluding,
            // The occupant is left exactly as it is. Always.
            stop_existing_service: false,
        }),
    )
}

/// Which live attempt holds which service or store.
///
/// This is how "two attempts may never share one service or store" is
/// enforced: a claim belongs to one test id until it is released.
#[derive(Debug, Clone, Default)]
pub struct Ledger {
    held: BTreeMap<String, String>,
    /// The grant each current holder was adopted on, and the counter the next
    /// one comes from. A release must present its own grant (h7f), so the
    /// ledger has to remember which grant is current for each test id:
    /// re-admitting the same attempt supersedes the old one, and a grant from
    /// a finished run is no longer a key to anything.
    grants: BTreeMap<String, u64>,
    next_grant: u64,
}

/// Proof that one attempt was adopted, and the only key to releasing what it
/// holds.
///
/// h7e made `assign` crate-visible so no caller could record a claim it was
/// not granted. Wave23Review found the other direction still open:
/// `Ledger::release(&mut self, test_id: &str)` was public and took any id, so a
/// refused attempt could clear the holder's claims and then be adopted
/// legitimately — the ledger's rule enforced on the taking and not on the
/// giving back.
///
/// The fields are private and there is no public constructor, so the only way
/// to hold one is to have been adopted: [`admit`] returns it, and
/// [`Ledger::release`] takes it. A test id is not proof of anything — it is a
/// name every caller can write — and that is why it is no longer the argument.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Holding {
    test_id: String,
    grant: u64,
}

impl Holding {
    /// Whose adoption this is. Readable because a harness logs it; it is not a
    /// way to build one.
    #[must_use]
    pub fn test_id(&self) -> &str {
        &self.test_id
    }
}

impl Ledger {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// The attempt currently holding `claim`, if any.
    #[must_use]
    pub fn holder(&self, claim: &str) -> Option<&str> {
        self.held.get(claim).map(String::as_str)
    }

    /// Record an attempt's claims. Returns the claims it could not take
    /// because another attempt holds them, or the [`Holding`] it was granted —
    /// never both. On a refusal nothing is recorded, so a refused attempt never
    /// half-owns a service and is handed no key to anyone's claims.
    ///
    /// Crate-visible, not public: [`admit`] is the only writer. A public
    /// `assign` let a caller record claims **without** a decision — the ledger
    /// is the one place where "two attempts may never share a service" is
    /// enforced, and recording into it is not a thing an embedder should be
    /// able to do on its own say-so. Deciding and recording are now one step,
    /// so no caller can take the second without the first.
    pub(crate) fn assign(&mut self, attempt: &Attempt) -> Result<Holding, Vec<String>> {
        let taken: Vec<String> = attempt
            .claims
            .iter()
            .filter(|c| self.holder(c).is_some_and(|who| who != attempt.test_id))
            .cloned()
            .collect();
        if !taken.is_empty() {
            return Err(taken);
        }
        for claim in &attempt.claims {
            self.held.insert(claim.clone(), attempt.test_id.clone());
        }
        // A fresh grant every adoption, so an older one for the same test id
        // stops working the moment the attempt is re-admitted: a key is to one
        // adoption, not to a name.
        self.next_grant += 1;
        let grant = self.next_grant;
        self.grants.insert(attempt.test_id.clone(), grant);
        Ok(Holding {
            test_id: attempt.test_id.clone(),
            grant,
        })
    }

    /// Release everything the holder of `holding` holds.
    ///
    /// Takes the [`Holding`] the adoption returned, not a test id: a name is
    /// something any caller can write, so taking one let a refused attempt
    /// clear the holder's claims and then be adopted (Wave23Review). A grant
    /// that is not the current one for its test id — already released, or
    /// superseded by a later adoption — releases nothing, and the answer says
    /// which it was rather than being silent.
    pub fn release(&mut self, holding: &Holding) -> bool {
        if self.grants.get(&holding.test_id) != Some(&holding.grant) {
            return false;
        }
        self.grants.remove(&holding.test_id);
        self.held.retain(|_, who| who != &holding.test_id);
        true
    }
}

/// Judge one attempt against the ledger **and** record it when it is adopted.
///
/// The module's own entry point, and the only writer of a [`Ledger`]. An
/// adoption takes the attempt's claims; anything else records nothing at all,
/// so a refused attempt never half-owns a service and a caller cannot record a
/// claim it was never granted.
/// h7f: the answer carries the [`Holding`] an adoption was granted, because a
/// release now needs it and the adoption is the only place it can come from.
/// A refusal carries none — there is nothing it may release.
#[derive(Debug, Clone, PartialEq, Eq)]
#[must_use]
pub struct Admitted {
    decision: Decision,
    holding: Option<Holding>,
}

impl Admitted {
    /// The judgement, unchanged in content from what `admit` used to return.
    #[must_use]
    pub fn decision(&self) -> &Decision {
        &self.decision
    }

    /// Was it adopted?
    #[must_use]
    pub fn is_adopt(&self) -> bool {
        self.decision.is_adopt()
    }

    /// The grant, when there is one. Consuming, so it is not copied around:
    /// one adoption, one key.
    #[must_use]
    pub fn into_holding(self) -> Option<Holding> {
        self.holding
    }
}

pub fn admit(attempt: &Attempt, ledger: &mut Ledger) -> Admitted {
    let decision = decide_with(attempt, ledger);
    if !decision.is_adopt() {
        return Admitted {
            decision,
            holding: None,
        };
    }
    // The recording step is the authority on whether the claims were taken,
    // and its answer is returned rather than asserted. A `debug_assert!` here
    // compiles out under `--release`, which is the one profile this runs in:
    // a disagreement between the judgement and the recording would then adopt
    // an attempt whose claims nobody holds — the exact half-ownership the
    // single-writer rule exists to prevent, and the inverse of the refusal the
    // debug build would have produced. The two must not be able to differ, and
    // if they ever do, the refusal wins.
    match ledger.assign(attempt) {
        Ok(holding) => Admitted {
            decision: Decision::Adopt,
            holding: Some(holding),
        },
        Err(_taken) => Admitted {
            decision: Decision::Refused {
                reasons: vec![Reason::ResourceAlreadyAssigned],
            },
            holding: None,
        },
    }
}

/// What a harness must do when an attempt is cancelled.
///
/// The kernel names the children to reclaim and, separately, the ones it must
/// leave strictly alone; it issues no signal itself. Environment and logs are
/// two distinct preservation duties, never one "cleanup".
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recovery {
    /// Children this attempt started, and only those.
    pub reclaim: Vec<String>,
    /// Seen inside the environment but not started here: never signalled.
    pub never_signal: Vec<String>,
    /// Pre-existing services are left running, whatever happened.
    pub leave_services_running: Vec<String>,
    /// The environment is kept for inspection, not deleted with the logs.
    pub preserve_environment: bool,
    /// The logs are preserved separately from the environment.
    pub preserve_logs_separately: bool,
}

/// The cancellation plan for one attempt.
#[must_use]
pub fn recovery_plan(attempt: &Attempt) -> Recovery {
    let mut reclaim = attempt.children.owned.clone();
    reclaim.sort();
    reclaim.dedup();
    let mut never_signal = attempt.children.foreign.items().to_vec();
    never_signal.sort();
    never_signal.dedup();
    // An owned child is reclaimed; anything also listed as foreign is not,
    // because an ownership claim that contradicts itself is not a licence.
    // A label that is not a label is handed back to nobody, in either list.
    reclaim.retain(|c| !never_signal.contains(c) && is_label(c));
    never_signal.retain(|c| is_label(c));
    let mut leave_services_running: Vec<String> = attempt
        .services
        .items()
        .iter()
        .map(|s| s.service.clone())
        .collect();
    leave_services_running.sort();
    leave_services_running.dedup();
    Recovery {
        reclaim,
        never_signal,
        leave_services_running,
        preserve_environment: true,
        preserve_logs_separately: true,
    }
}
