//! F02 — purpose selection and a setup that can be resumed, as a decision
//! kernel.
//!
//! Given the chosen purposes, the target project, the allowed tools, the
//! existing configuration and the stored record of earlier steps, this module
//! answers two things: the **plan** — required and optional steps in order,
//! the files it would create or change, the services and external sends it
//! would cause, what each choice affects, and the recovery and first-use plan
//! — and, for each answer a user gives, the **next state** of the flow.
//!
//! It writes nothing, runs nothing, sends nothing, reads no clock and no
//! environment. Every duration is absent on purpose: F02-CH's timing is about
//! a product that is not staged here, so no observed duration appears as a
//! default anywhere in this module.
//!
//! Every fact that can be unknown has `NotObserved` as its own value and its
//! `Default`, and it never reads as done, absent or agreed. In particular
//! *no* is not *later*, and silence is neither.

use std::collections::{BTreeMap, BTreeSet};

/// The closed alphabet for every identifier this kernel repeats back: a step
/// id, a purpose id, a tool name, a file label, a service name. ASCII letters,
/// digits, `-`, `_`, `.`, 1..=64 bytes.
///
/// A path, a URL, a token or an environment value is not a label, is never
/// echoed, and refuses whatever named it.
#[must_use]
pub fn is_label(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// What the user says the setup is for.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum Purpose {
    /// Work on this machine only. Needs no device registration and no sync.
    LocalWork,
    /// Use this machine from another device too.
    RemoteAccess,
    /// Keep state in step across machines.
    RemoteSync,
    /// Let more than one person in.
    Collaboration,
}

/// One step of the setup, named and ordered by the kernel, never by a string
/// from the caller.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum Step {
    /// Check what is already here. Reads only.
    Precheck,
    /// Write the local configuration.
    WriteLocalConfig,
    /// Make the project's own workspace.
    PrepareWorkspace,
    /// Record which tools are allowed.
    RecordAllowedTools,
    /// Start the local service.
    StartLocalService,
    /// Register this device with the remote side. Never local-by-default.
    RegisterDevice,
    /// Turn on remote sync. Never local-by-default.
    EnableRemoteSync,
    /// Invite other people.
    InviteCollaborators,
}

impl Step {
    /// The step's stable id. A label, by construction.
    #[must_use]
    pub fn id(self) -> &'static str {
        match self {
            Step::Precheck => "precheck",
            Step::WriteLocalConfig => "write-local-config",
            Step::PrepareWorkspace => "prepare-workspace",
            Step::RecordAllowedTools => "record-allowed-tools",
            Step::StartLocalService => "start-local-service",
            Step::RegisterDevice => "register-device",
            Step::EnableRemoteSync => "enable-remote-sync",
            Step::InviteCollaborators => "invite-collaborators",
        }
    }

    /// Whether this step reaches outside the machine.
    #[must_use]
    pub fn is_remote(self) -> bool {
        matches!(
            self,
            Step::RegisterDevice | Step::EnableRemoteSync | Step::InviteCollaborators
        )
    }

    /// The steps this one's result depends on. Changing one of these replans
    /// this step; changing anything else does not.
    #[must_use]
    pub fn depends_on(self) -> &'static [Step] {
        match self {
            Step::Precheck => &[],
            Step::WriteLocalConfig => &[Step::Precheck],
            Step::PrepareWorkspace => &[Step::WriteLocalConfig],
            Step::RecordAllowedTools => &[Step::WriteLocalConfig],
            Step::StartLocalService => &[Step::WriteLocalConfig, Step::PrepareWorkspace],
            Step::RegisterDevice => &[Step::WriteLocalConfig],
            Step::EnableRemoteSync => &[Step::RegisterDevice],
            Step::InviteCollaborators => &[Step::RegisterDevice],
        }
    }
}

/// The full step order. Every plan is a subsequence of this, so two plans are
/// always comparable and the order never depends on a map's iteration.
pub const STEP_ORDER: [Step; 8] = [
    Step::Precheck,
    Step::WriteLocalConfig,
    Step::PrepareWorkspace,
    Step::RecordAllowedTools,
    Step::StartLocalService,
    Step::RegisterDevice,
    Step::EnableRemoteSync,
    Step::InviteCollaborators,
];

/// What the user answered about one step that can be deferred.
///
/// Four distinct values. *No* is a refusal of the feature; *later* is an
/// explicit deferral; *unanswered* is neither, and never consent.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Answer {
    /// Asked, nothing came back — or never asked. Not a no, not a later, and
    /// never a yes.
    #[default]
    Unanswered,
    /// Explicitly declined. The feature is not wanted.
    No,
    /// Explicitly deferred. The feature is wanted, not now.
    Later,
    /// Explicitly agreed.
    Yes,
}

impl Answer {
    /// Whether this answer permits the step to be planned now. Only `Yes`.
    #[must_use]
    pub fn permits(self) -> bool {
        self == Answer::Yes
    }
}

/// A fingerprint of a step's input, as the caller computed it.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub enum Fingerprint {
    /// Not computed. Never matches anything, not even itself.
    #[default]
    NotObserved,
    Value(String),
}

impl Fingerprint {
    /// Whether two fingerprints are known to be the same input. Two
    /// unobserved fingerprints are *not* the same: nobody looked twice.
    #[must_use]
    pub fn same_as(&self, other: &Fingerprint) -> bool {
        match (self, other) {
            (Fingerprint::Value(a), Fingerprint::Value(b)) => a == b,
            _ => false,
        }
    }
}

/// What the stored record says about a step having finished.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Evidence {
    /// No evidence was read. Never "it completed".
    #[default]
    NotObserved,
    /// Read, and the step did not complete.
    NotCompleted,
    /// Read, and the step completed with a result that was checked.
    Completed,
    /// Read, and the step failed. Never recorded as complete.
    Failed { cause: Cause },
}

/// Why a step failed, as a closed vocabulary. No free text, so no secret, no
/// path and no environment value can travel in one.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Cause {
    /// A tool the step needs is not available.
    ToolUnavailable,
    /// The configuration could not be written.
    ConfigurationNotWritable,
    /// Another writer holds this configuration.
    ConfigurationHeldByAnother,
    /// The local service did not come up.
    ServiceDidNotStart,
    /// The remote side refused.
    RemoteRefused,
    /// The step ran out of its budget. The budget itself is the caller's.
    BudgetExhausted,
    /// Interrupted before it finished.
    Interrupted,
}

/// One step's stored record.
#[derive(Clone, Debug, Default)]
pub struct StoredStep {
    pub fingerprint: Fingerprint,
    pub evidence: Evidence,
}

/// Who holds the configuration being set up. One writer per configuration.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub enum Writer {
    /// Nobody checked. Never "it is free".
    #[default]
    NotObserved,
    /// Checked, and nobody holds it.
    Free,
    /// Held by this setup.
    This,
    /// Held by somebody else. Nothing is planned for writing.
    Another,
}

/// The existing configuration, as the caller read it.
#[derive(Clone, Debug, Default)]
pub struct Existing {
    pub writer: Writer,
    /// Files already present, by label. Used to tell a create from a change.
    pub files: BTreeSet<String>,
    /// Whether a local service is already running.
    pub service_running: Answer,
}

/// Everything the setup was told.
#[derive(Clone, Debug)]
pub struct SetupRequest {
    /// What the setup is for. Empty means nothing was chosen.
    pub purposes: BTreeSet<Purpose>,
    /// The target project, as an opaque label.
    pub project: String,
    /// The tools the user allowed, by label.
    pub allowed_tools: BTreeSet<String>,
    pub existing: Existing,
    /// The stored record of earlier steps.
    pub stored: BTreeMap<String, StoredStep>,
    /// The fingerprint the caller computed for each step's current input.
    pub current: BTreeMap<String, Fingerprint>,
    /// The user's answer for each deferrable step.
    pub answers: BTreeMap<String, Answer>,
    /// The **tag** of the plan the user last agreed to, when there is one —
    /// [`Plan::tag`], not [`Plan::fingerprint`].
    ///
    /// f2op2 (Wave23Review): this was compared against the raw fingerprint,
    /// which no boundary publishes — the fingerprint names the files a plan
    /// touches, so the JSON answer carries only its digest. A caller could
    /// therefore hold nothing that would ever match, and `consent_still_valid`
    /// was `false` for a plan agreed to a moment earlier. The comparison is now
    /// on the value the caller is actually given.
    pub agreed_plan: Option<String>,
}

impl SetupRequest {
    /// A request for one project with nothing chosen and nothing stored.
    #[must_use]
    pub fn new(project: impl Into<String>) -> Self {
        SetupRequest {
            purposes: BTreeSet::new(),
            project: project.into(),
            allowed_tools: BTreeSet::new(),
            existing: Existing::default(),
            stored: BTreeMap::new(),
            current: BTreeMap::new(),
            answers: BTreeMap::new(),
            agreed_plan: None,
        }
    }

    /// The user's answer for one step. Absent is `Unanswered`, never a no.
    #[must_use]
    pub fn answer_for(&self, step: Step) -> Answer {
        self.answers.get(step.id()).copied().unwrap_or_default()
    }

    fn stored_for(&self, step: Step) -> StoredStep {
        self.stored.get(step.id()).cloned().unwrap_or_default()
    }

    fn current_for(&self, step: Step) -> Fingerprint {
        self.current.get(step.id()).cloned().unwrap_or_default()
    }
}

/// What a step will do when it runs.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Disposition {
    /// Must happen for the chosen purposes to work at all.
    Required,
    /// Wanted, and the setup works without it.
    Optional,
}

/// Why a step is in the plan, or why it is not.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Placement {
    /// Plan it now.
    Planned,
    /// Already done with the same input: not planned again.
    AlreadySettled,
    /// Its own input changed, or something it depends on is being replanned.
    Replanned { because: Replan },
    /// Deferred by an explicit *later*. Not a wait, not a failure.
    Deferred,
    /// Declined by an explicit *no*.
    Declined,
    /// Nobody answered. Not planned, and not consent.
    Unanswered,
    /// It failed before and must be resumed.
    Resume { cause: Cause },
    /// Not needed for the chosen purposes.
    NotNeeded,
    /// Blocked: something must change before it can be planned.
    Blocked { reason: Blocker },
}

/// Why a step is replanned.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Replan {
    /// This step's own input fingerprint differs from the stored one.
    OwnInputChanged,
    /// A step it depends on is being planned again.
    DependencyReplanned,
    /// There is no stored fingerprint to compare with.
    NothingStoredToCompare,
}

/// Why a step cannot be planned at all.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Blocker {
    /// Another writer holds this configuration.
    ConfigurationHeldByAnother,
    /// Whether anyone holds it was never checked.
    WriterNotObserved,
    /// A tool this step needs is not in the allowed set.
    ToolNotAllowed,
    /// The project is not a label.
    ProjectNotALabel,
}

/// One step in the plan.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PlannedStep {
    pub step: Step,
    pub disposition: Disposition,
    pub placement: Placement,
    /// Files this step would create, by label, in order.
    pub creates: Vec<String>,
    /// Files this step would change, by label, in order. A file that is not
    /// planned for writing appears in neither list.
    pub changes: Vec<String>,
    /// Services this step would start.
    pub starts_services: Vec<String>,
    /// Whether this step sends anything outside the machine.
    pub sends_externally: bool,
    /// What choosing this step affects, in the kernel's own words.
    pub affects: Affects,
}

impl PlannedStep {
    /// Whether this step will actually run if the plan is applied now.
    #[must_use]
    pub fn runs_now(&self) -> bool {
        matches!(
            self.placement,
            Placement::Planned | Placement::Replanned { .. } | Placement::Resume { .. }
        )
    }
}

/// What a step's choice affects. A closed vocabulary, so the explanation can
/// never carry a value.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Affects {
    /// Only this machine's own files.
    LocalFilesOnly,
    /// This machine's files and a local service's lifetime.
    LocalFilesAndService,
    /// Identity visible to the remote side.
    RemoteIdentity,
    /// State copied off this machine.
    RemoteStateCopy,
    /// Other people's access to this project.
    OtherPeoplesAccess,
    /// Nothing: the step reads only.
    NothingItReadsOnly,
}

/// What the user may do from the current state.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Move {
    /// Give the current state's answer and go on.
    Next,
    /// Go back one state. Always allowed except at the first.
    Back,
    /// Defer the whole setup. Never a no.
    Later,
    /// Stop. Nothing recorded as complete.
    Cancel,
}

/// The states of the setup flow, in order.
#[derive(Clone, Copy, Debug, Default, Eq, Ord, PartialEq, PartialOrd)]
pub enum Phase {
    /// Choose the purposes.
    #[default]
    Select,
    /// Check what is already here. Reads only.
    Precheck,
    /// Show what would happen.
    Preview,
    /// Ask for agreement to exactly that plan.
    Consent,
    /// Do it.
    Apply,
    /// Check the result.
    Confirm,
}

impl Phase {
    /// The moves allowed from this phase. `Back` is allowed everywhere but the
    /// first; `Later` and `Cancel` everywhere.
    #[must_use]
    pub fn moves(self) -> Vec<Move> {
        let mut moves = vec![Move::Next];
        if self != Phase::Select {
            moves.push(Move::Back);
        }
        moves.push(Move::Later);
        moves.push(Move::Cancel);
        moves
    }

    fn previous(self) -> Phase {
        match self {
            Phase::Select | Phase::Precheck => Phase::Select,
            Phase::Preview => Phase::Precheck,
            Phase::Consent => Phase::Preview,
            Phase::Apply => Phase::Consent,
            Phase::Confirm => Phase::Apply,
        }
    }

    fn next(self) -> Phase {
        match self {
            Phase::Select => Phase::Precheck,
            Phase::Precheck => Phase::Preview,
            Phase::Preview => Phase::Consent,
            Phase::Consent => Phase::Apply,
            Phase::Apply => Phase::Confirm,
            Phase::Confirm => Phase::Confirm,
        }
    }
}

/// Where the flow goes next, and why.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Transition {
    pub phase: Phase,
    /// Whether the flow is waiting for an approval from outside this machine.
    /// A local-only setup with the device step deferred is never waiting.
    pub awaiting_remote_approval: bool,
    /// Set when this transition recorded nothing and finished nothing.
    pub recorded_complete: bool,
    pub note: TransitionNote,
}

/// Why a transition went where it did.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TransitionNote {
    /// The ordinary step forward.
    Advanced,
    /// Went back one phase; nothing was recorded.
    WentBack,
    /// The whole setup was deferred; nothing was recorded.
    DeferredWholeSetup,
    /// Cancelled; nothing was recorded as complete.
    Cancelled,
    /// The plan differs from the one that was agreed, so agreement is needed
    /// again before anything is applied.
    PlanChangedSinceConsent,
    /// Nothing was chosen, so there is nothing to plan.
    NothingChosen,
    /// A step failed; the flow stays where it can be resumed.
    StepFailed { step: Step, cause: Cause },
    /// Something blocks the plan.
    Blocked { reason: Blocker },
}

/// What the user is shown while a local setup is usable and remote features
/// are not configured. The two are separate values on purpose: a local start
/// never reads as a half-finished remote one.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Status {
    /// Whether local work is ready right now.
    pub local_ready: bool,
    /// Remote features that are not configured, by step id, in plan order.
    pub remote_unconfigured: Vec<String>,
    /// Steps deferred by an explicit *later*, by step id.
    pub deferred: Vec<String>,
    /// Steps declined by an explicit *no*, by step id.
    pub declined: Vec<String>,
    /// Steps nobody answered, by step id. Neither deferred nor declined.
    pub unanswered: Vec<String>,
}

/// How to pick a failed setup back up.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Resumption {
    /// The step that failed, by id.
    pub step: String,
    pub cause: Cause,
    /// The steps still to do after it, by id, in plan order.
    pub remaining: Vec<String>,
}

/// What to do once the setup is done.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FirstUse {
    /// Open the project locally; nothing remote is configured.
    OpenProjectLocally,
    /// Open it locally, and finish the remote steps when wanted.
    OpenLocallyAndFinishRemoteLater,
    /// Nothing to open yet: the required local steps are not done.
    FinishTheRequiredStepsFirst,
}

/// The whole answer to one request.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Plan {
    /// Every step the chosen purposes imply, in [`STEP_ORDER`].
    pub steps: Vec<PlannedStep>,
    pub status: Status,
    /// Set when a step failed and the setup must be resumed.
    pub resumption: Option<Resumption>,
    pub first_use: FirstUse,
    /// A fingerprint of this plan, so a caller can tell whether the plan it
    /// agreed to is the plan it is about to apply. Not an attestation.
    ///
    /// Readable, and it names the files the plan touches: in-crate callers may
    /// compare it, boundaries publish [`Plan::tag`] instead.
    pub fingerprint: String,
    /// The published identity of this plan: the digest of `fingerprint`.
    ///
    /// The one value a caller outside the crate is given, and therefore the one
    /// `agreed_plan` is compared against (f2op2). Computed here rather than at
    /// each boundary so the comparison and the published value cannot drift
    /// apart — which is exactly how they came apart before.
    pub tag: String,
    /// Whether this plan may be applied without asking again.
    pub consent_still_valid: bool,
}

impl Plan {
    /// The steps that would run if this plan were applied now, by id.
    #[must_use]
    pub fn running_steps(&self) -> Vec<String> {
        self.steps
            .iter()
            .filter(|s| s.runs_now())
            .map(|s| s.step.id().to_string())
            .collect()
    }

    /// Every file this plan would write, by label, creates and changes alike.
    #[must_use]
    pub fn written_files(&self) -> Vec<String> {
        let mut files: Vec<String> = Vec::new();
        for step in self.steps.iter().filter(|s| s.runs_now()) {
            files.extend(step.creates.iter().cloned());
            files.extend(step.changes.iter().cloned());
        }
        files
    }

    /// Whether this plan causes anything to leave the machine.
    #[must_use]
    pub fn sends_externally(&self) -> bool {
        self.steps
            .iter()
            .any(|s| s.runs_now() && s.sends_externally)
    }
}

/// Which steps the chosen purposes need, and how badly.
fn disposition_for(step: Step, purposes: &BTreeSet<Purpose>) -> Option<Disposition> {
    let wants = |p: Purpose| purposes.contains(&p);
    let any_remote = wants(Purpose::RemoteAccess) || wants(Purpose::RemoteSync);
    match step {
        // The local steps are required by every purpose, local included.
        Step::Precheck | Step::WriteLocalConfig | Step::PrepareWorkspace => {
            Some(Disposition::Required)
        }
        Step::RecordAllowedTools | Step::StartLocalService => Some(Disposition::Required),
        // Device registration and remote sync are never part of a local
        // start: they appear only when a remote purpose was chosen, and even
        // then they are optional — local work stands without them.
        Step::RegisterDevice => {
            (any_remote || wants(Purpose::Collaboration)).then_some(Disposition::Optional)
        }
        Step::EnableRemoteSync => wants(Purpose::RemoteSync).then_some(Disposition::Optional),
        Step::InviteCollaborators => wants(Purpose::Collaboration).then_some(Disposition::Optional),
    }
}

/// What one step touches.
fn affects_of(step: Step) -> Affects {
    match step {
        Step::Precheck => Affects::NothingItReadsOnly,
        Step::WriteLocalConfig | Step::PrepareWorkspace | Step::RecordAllowedTools => {
            Affects::LocalFilesOnly
        }
        Step::StartLocalService => Affects::LocalFilesAndService,
        Step::RegisterDevice => Affects::RemoteIdentity,
        Step::EnableRemoteSync => Affects::RemoteStateCopy,
        Step::InviteCollaborators => Affects::OtherPeoplesAccess,
    }
}

/// The files one step owns, by label. Fixed names: nothing from the caller.
fn files_of(step: Step) -> &'static [&'static str] {
    match step {
        Step::WriteLocalConfig => &["config.json"],
        Step::PrepareWorkspace => &["workspace.json", "README.md"],
        Step::RecordAllowedTools => &["tools.json"],
        Step::RegisterDevice => &["device.json"],
        Step::EnableRemoteSync => &["sync.json"],
        Step::Precheck | Step::StartLocalService | Step::InviteCollaborators => &[],
    }
}

/// The services one step starts.
fn services_of(step: Step) -> &'static [&'static str] {
    match step {
        Step::StartLocalService => &["local-service"],
        _ => &[],
    }
}

/// The tools one step needs from the allowed set.
fn tools_of(step: Step) -> &'static [&'static str] {
    match step {
        Step::StartLocalService => &["service-runner"],
        Step::RegisterDevice | Step::EnableRemoteSync => &["network-client"],
        _ => &[],
    }
}

/// Decide where one step stands, given everything stored and answered.
fn placement_for(
    request: &SetupRequest,
    step: Step,
    disposition: Disposition,
    replanned: &BTreeSet<Step>,
) -> Placement {
    // A blocked configuration blocks every writing step, and not knowing who
    // holds it blocks it too: one writer per configuration, established.
    if !files_of(step).is_empty() || !services_of(step).is_empty() {
        match request.existing.writer {
            Writer::Another => {
                return Placement::Blocked {
                    reason: Blocker::ConfigurationHeldByAnother,
                }
            }
            Writer::NotObserved => {
                return Placement::Blocked {
                    reason: Blocker::WriterNotObserved,
                }
            }
            Writer::Free | Writer::This => {}
        }
    }
    for tool in tools_of(step) {
        if !request.allowed_tools.contains(*tool) {
            return Placement::Blocked {
                reason: Blocker::ToolNotAllowed,
            };
        }
    }

    // An optional step needs an explicit yes. No, later and silence are three
    // different answers and none of them is consent.
    if disposition == Disposition::Optional {
        match request.answer_for(step) {
            Answer::No => return Placement::Declined,
            Answer::Later => return Placement::Deferred,
            Answer::Unanswered => return Placement::Unanswered,
            Answer::Yes => {}
        }
    }

    let stored = request.stored_for(step);
    if let Evidence::Failed { cause } = stored.evidence {
        return Placement::Resume { cause };
    }

    let settled_or_planned = match stored.evidence {
        // Completed, and the input it completed with is the input now: do not
        // plan it again, and do not write its files.
        Evidence::Completed => {
            let current = request.current_for(step);
            if stored.fingerprint.same_as(&current) {
                Placement::AlreadySettled
            } else if matches!(stored.fingerprint, Fingerprint::NotObserved)
                || matches!(current, Fingerprint::NotObserved)
            {
                Placement::Replanned {
                    because: Replan::NothingStoredToCompare,
                }
            } else {
                Placement::Replanned {
                    because: Replan::OwnInputChanged,
                }
            }
        }
        Evidence::NotCompleted | Evidence::NotObserved => Placement::Planned,
        Evidence::Failed { cause } => Placement::Resume { cause },
    };

    // A step that is otherwise settled is planned again when something it
    // depends on is being run again — and *only* then. A step that was going
    // to run anyway is simply planned; calling that a replan would say a
    // dependency caused something it did not.
    if settled_or_planned == Placement::AlreadySettled
        && step.depends_on().iter().any(|d| replanned.contains(d))
    {
        return Placement::Replanned {
            because: Replan::DependencyReplanned,
        };
    }
    settled_or_planned
}

/// A fingerprint over a plan: the steps that would run and the files they
/// would write, in a fixed order.
///
/// It identifies a plan so that "is this the plan I agreed to?" has an answer.
/// It is not an attestation and nothing is signed.
#[must_use]
pub fn plan_fingerprint(steps: &[PlannedStep]) -> String {
    let mut out = String::from("f02v1");
    for step in steps.iter().filter(|s| s.runs_now()) {
        out.push(':');
        out.push_str(step.step.id());
        // A create and a change of the same name are different plans, so they
        // print differently: `+` created, `~` changed.
        for file in &step.creates {
            out.push('+');
            out.push_str(file);
        }
        for file in &step.changes {
            out.push('~');
            out.push_str(file);
        }
    }
    out
}

/// The published identity of a plan: the digest of its fingerprint.
///
/// A fingerprint lists the files a plan creates and changes, so it is not a
/// thing to hand out; its digest identifies the same plan and describes
/// nothing. This is the value boundaries publish and the value `agreed_plan`
/// is compared against — one function, so the two cannot differ (f2op2).
#[must_use]
pub fn plan_tag(fingerprint: &str) -> String {
    crate::snapshot::sha256(fingerprint.as_bytes())
}

/// Build the plan for one request.
///
/// Nothing is written, started or sent: the answer says what *would* happen.
/// Steps come back in [`STEP_ORDER`], so two plans are always comparable.
#[must_use]
pub fn plan(request: &SetupRequest) -> Plan {
    let project_ok = is_label(&request.project);
    let mut steps: Vec<PlannedStep> = Vec::new();
    let mut replanned: BTreeSet<Step> = BTreeSet::new();

    for step in STEP_ORDER {
        let Some(disposition) = disposition_for(step, &request.purposes) else {
            steps.push(bare(step, Disposition::Optional, Placement::NotNeeded));
            continue;
        };
        let placement = if project_ok {
            placement_for(request, step, disposition, &replanned)
        } else {
            Placement::Blocked {
                reason: Blocker::ProjectNotALabel,
            }
        };
        if matches!(
            placement,
            Placement::Planned | Placement::Replanned { .. } | Placement::Resume { .. }
        ) {
            replanned.insert(step);
        }
        steps.push(described(request, step, disposition, placement));
    }

    let status = status_of(request, &steps);
    let resumption = resumption_of(&steps);
    let first_use = first_use_of(&steps, &status);
    let fingerprint = plan_fingerprint(&steps);
    let tag = plan_tag(&fingerprint);
    // Against the tag, which is what a caller can hold. See `agreed_plan`.
    let consent_still_valid = request
        .agreed_plan
        .as_ref()
        .is_some_and(|agreed| *agreed == tag);
    Plan {
        steps,
        status,
        resumption,
        first_use,
        fingerprint,
        tag,
        consent_still_valid,
    }
}

fn bare(step: Step, disposition: Disposition, placement: Placement) -> PlannedStep {
    PlannedStep {
        step,
        disposition,
        placement,
        creates: Vec::new(),
        changes: Vec::new(),
        starts_services: Vec::new(),
        sends_externally: false,
        affects: affects_of(step),
    }
}

/// Fill in what a step would do — but only when it will actually run. A step
/// that is settled, deferred, declined, unanswered or blocked writes nothing,
/// so an untouched file is never listed for writing.
fn described(
    request: &SetupRequest,
    step: Step,
    disposition: Disposition,
    placement: Placement,
) -> PlannedStep {
    let mut planned = bare(step, disposition, placement);
    if !planned.runs_now() {
        return planned;
    }
    for file in files_of(step) {
        if request.existing.files.contains(*file) {
            planned.changes.push((*file).to_string());
        } else {
            planned.creates.push((*file).to_string());
        }
    }
    planned.starts_services = services_of(step).iter().map(|s| (*s).to_string()).collect();
    planned.sends_externally = step.is_remote();
    planned
}

fn status_of(request: &SetupRequest, steps: &[PlannedStep]) -> Status {
    let mut remote_unconfigured = Vec::new();
    let mut deferred = Vec::new();
    let mut declined = Vec::new();
    let mut unanswered = Vec::new();
    let mut local_ready = !request.purposes.is_empty();
    for planned in steps {
        let id = planned.step.id().to_string();
        match planned.placement {
            Placement::Deferred => deferred.push(id.clone()),
            Placement::Declined => declined.push(id.clone()),
            Placement::Unanswered => unanswered.push(id.clone()),
            _ => {}
        }
        // A remote feature counts as unconfigured unless it is settled.
        if planned.step.is_remote()
            && !matches!(
                planned.placement,
                Placement::AlreadySettled | Placement::NotNeeded
            )
        {
            remote_unconfigured.push(id);
        }
        // Local readiness is about the required local steps only, and it is
        // reported separately from anything remote.
        if planned.disposition == Disposition::Required
            && !planned.step.is_remote()
            && !matches!(planned.placement, Placement::AlreadySettled)
        {
            local_ready = false;
        }
    }
    Status {
        local_ready,
        remote_unconfigured,
        deferred,
        declined,
        unanswered,
    }
}

fn resumption_of(steps: &[PlannedStep]) -> Option<Resumption> {
    let at = steps
        .iter()
        .position(|s| matches!(s.placement, Placement::Resume { .. }))?;
    let Placement::Resume { cause } = steps[at].placement else {
        return None;
    };
    Some(Resumption {
        step: steps[at].step.id().to_string(),
        cause,
        // Everything after it that still has something to do.
        remaining: steps[at + 1..]
            .iter()
            .filter(|s| {
                !matches!(
                    s.placement,
                    Placement::NotNeeded | Placement::AlreadySettled | Placement::Declined
                )
            })
            .map(|s| s.step.id().to_string())
            .collect(),
    })
}

fn first_use_of(steps: &[PlannedStep], status: &Status) -> FirstUse {
    let local_required_outstanding = steps.iter().any(|s| {
        s.disposition == Disposition::Required
            && !s.step.is_remote()
            && !matches!(s.placement, Placement::AlreadySettled)
    });
    if local_required_outstanding {
        return FirstUse::FinishTheRequiredStepsFirst;
    }
    if status.remote_unconfigured.is_empty() {
        FirstUse::OpenProjectLocally
    } else {
        FirstUse::OpenLocallyAndFinishRemoteLater
    }
}

/// Decide where the flow goes when the user makes one move from one phase.
///
/// Nothing is applied here either: the answer is which phase comes next and
/// whether anything may be recorded as complete.
///
/// An unanswered question is never consent, so `Move::Next` out of `Consent`
/// advances only when the plan on the table is exactly the plan that was
/// agreed to. A local-only setup with the device step deferred never enters a
/// remote approval wait — `awaiting_remote_approval` is true only while a
/// remote step is actually running.
#[must_use]
pub fn advance(request: &SetupRequest, from: Phase, user_move: Move, plan: &Plan) -> Transition {
    let waiting = |phase: Phase| {
        phase == Phase::Apply
            && plan
                .steps
                .iter()
                .any(|s| s.step.is_remote() && s.runs_now())
    };
    let settled = |phase: Phase, note: TransitionNote| Transition {
        phase,
        awaiting_remote_approval: waiting(phase),
        recorded_complete: false,
        note,
    };

    match user_move {
        Move::Back => settled(from.previous(), TransitionNote::WentBack),
        // Deferring or cancelling records nothing, finishes nothing, and does
        // not become a no.
        Move::Later => settled(from, TransitionNote::DeferredWholeSetup),
        Move::Cancel => settled(from, TransitionNote::Cancelled),
        Move::Next => {
            if request.purposes.is_empty() {
                return settled(Phase::Select, TransitionNote::NothingChosen);
            }
            if let Some(blocked) = plan.steps.iter().find_map(|s| match s.placement {
                Placement::Blocked { reason } => Some(reason),
                _ => None,
            }) {
                return settled(Phase::Precheck, TransitionNote::Blocked { reason: blocked });
            }
            if let Some(resumption) = &plan.resumption {
                let step = plan
                    .steps
                    .iter()
                    .find(|s| s.step.id() == resumption.step)
                    .map(|s| s.step)
                    .unwrap_or(Step::Precheck);
                return settled(
                    Phase::Apply,
                    TransitionNote::StepFailed {
                        step,
                        cause: resumption.cause,
                    },
                );
            }
            // Leaving Consent needs the agreed plan to be this plan.
            if from == Phase::Consent && !plan.consent_still_valid {
                return settled(Phase::Consent, TransitionNote::PlanChangedSinceConsent);
            }
            let next = from.next();
            Transition {
                phase: next,
                awaiting_remote_approval: waiting(next),
                // Only reaching Confirm with nothing outstanding finishes it.
                recorded_complete: next == Phase::Confirm
                    && plan.resumption.is_none()
                    && plan.status.local_ready,
                note: TransitionNote::Advanced,
            }
        }
    }
}
