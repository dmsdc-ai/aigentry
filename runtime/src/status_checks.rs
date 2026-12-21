//! A07 — limited status checks: the *decision kernel*.
//!
//! This module decides what may be checked and what the answers mean. It runs
//! nothing: no probe, no process, no file read, no connection, no cache. A
//! harness observes locally installed things and hands the observations back;
//! the kernel is a pure function of the declarations plus those observations.
//!
//! Default diagnosis is local-install only. A checker that would need an
//! external download is never invoked and leaves a local-not-installed reason
//! with zero external requests. `npm exec`, registry requests, audit sends,
//! automatic key generation and changing an existing daemon are outside the
//! permitted vocabulary and are refused the same way — they are not even
//! expressible as something this kernel would run.
//!
//! The real Devkit lookup change (#1382) is on hold and is neither designed
//! nor touched here.

use std::collections::BTreeMap;

/// Whether a check decides the overall verdict.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Requirement {
    Required,
    Optional,
}

/// The local things a default diagnosis is permitted to look at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalTarget {
    /// Is this component installed where it is supposed to be?
    InstalledArtifact,
    /// A read-only status query of a named local service.
    LocalServiceStatus,
    /// Read a local configuration value.
    LocalConfigRead,
}

/// Things a status check may never do. Declaring one is not a request: the
/// kernel refuses it and nothing is invoked.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Forbidden {
    NpmExec,
    RegistryRequest,
    AuditSend,
    KeyGeneration,
    DaemonChange,
}

/// What a check would look at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    Local(LocalTarget),
    /// Outside the permitted vocabulary; carried so a caller's declaration can
    /// be refused explicitly rather than silently dropped.
    NotPermitted(Forbidden),
}

/// One check, as the caller declares it.
#[derive(Debug, Clone)]
pub struct Check {
    pub id: String,
    pub requirement: Requirement,
    pub target: Target,
    /// The checker cannot run without fetching something first.
    pub needs_external_download: bool,
}

/// The only shape a harness-chosen identifier may take.
///
/// Check ids and owned-child labels are strings the harness picks, and a
/// string is where a path or a secret would ride into an answer. The alphabet
/// is closed: ASCII letters, digits, hyphen and underscore, 1 to 64 characters.
/// A rejected label is never echoed back, not even in a `Debug` rendering.
#[must_use]
pub fn is_label(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// What a harness actually saw locally.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// Installed and usable.
    Present,
    /// Not installed locally.
    Missing,
    /// Installed but not usable.
    Broken,
    /// The platform does not support it at all.
    Unsupported,
    /// The check was started and nothing came back.
    NoAnswer,
}

/// What the harness says about outbound requests made while checking.
///
/// A hardcoded zero would be the kernel asserting of the *run* what is only
/// true of *itself*. The harness is the only party that can see an outbound
/// request, so it must be able to say "none", "some", or "I did not watch".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum OutboundReport {
    /// Nobody watched. Not a zero.
    #[default]
    NotReported,
    /// Watched, and nothing left this host for this check.
    ReportedNone,
    /// This many requests left the host. Any non-zero is a failure.
    Reported(u32),
}

/// One observation the harness hands back.
#[derive(Debug, Clone)]
pub struct Observation {
    pub id: String,
    pub outcome: Outcome,
    /// How long this check took, from the start of the run.
    pub elapsed_ms: u64,
    /// A process the harness started for this check, if any. Only these may
    /// ever be reclaimed.
    pub owned_child: Option<String>,
    /// Outbound requests observed while this check ran.
    pub outbound: OutboundReport,
}

/// The time budget for the whole run (B03's `doctor --timeout`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Budget {
    pub limit_ms: u64,
}

/// Where one check got to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    /// Declared, not started.
    Waiting,
    /// Started, an answer arrived, the verdict is not final.
    Observed,
    /// Settled.
    Complete,
    /// The budget ran out first.
    TimedOut,
    /// The caller cancelled before it settled.
    Cancelled,
}

/// Why a row says what it says. A closed vocabulary: no free text, no path.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Reason {
    /// Present locally.
    LocallyInstalled,
    /// Not installed locally — including a checker that was not invoked
    /// because it would have had to download something first.
    LocalNotInstalled,
    /// Installed but unusable.
    LocalInstallBroken,
    /// The platform does not support it. Never a required failure on its own.
    FeatureUnsupported,
    /// A required check that never answered: unconfirmed, never passed.
    Unconfirmed,
    /// The declaration asked for something a status check may not do.
    OutsidePermittedVocabulary(Forbidden),
    /// The run was cancelled before this check settled.
    CancelledByCaller,
    /// No observation was supplied at all.
    NotObserved,
    /// An outbound request was reported for this check. A status check may not
    /// reach the network at all, so this fails the row and the run.
    OutboundRequestReported,
    /// The check ran and nobody watched for outbound requests. Not a zero.
    OutboundUnconfirmed,
    /// The id was not a label. The offending value is deliberately absent:
    /// echoing it is exactly the leak this rule exists to prevent.
    IdNotALabel,
    /// An owned-child label was not a label, so nothing may be reclaimed.
    ChildLabelNotALabel,
}

/// What the caller should do next. Also a closed vocabulary: every action is
/// local and read-only, and a retry is a *new read request*, never a resumed
/// one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Action {
    /// Nothing to do.
    None,
    /// Install this component locally, by hand or by the local installer.
    InstallLocally,
    /// Repair the existing local installation.
    RepairLocalInstall,
    /// Ask again as a fresh read; the previous request is finished.
    RetryAsNewRead,
    /// Nothing can be done: the platform does not support it.
    NoneUnsupported,
    /// Remove this check from the request; it may not be asked for.
    WithdrawDeclaration,
}

/// One row of the answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub id: String,
    pub requirement: Requirement,
    pub status: Status,
    pub reason: Reason,
    pub elapsed_ms: u64,
    pub next: Action,
    /// Whether a checker was actually invoked for this row.
    pub invoked: bool,
}

/// The overall result of the run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Overall {
    /// Every required check answered and passed.
    Ok,
    /// At least one required check is missing or broken.
    Failed,
    /// No required failure, but a required check is unconfirmed.
    Unconfirmed,
    /// The caller cancelled; completed rows still stand.
    Cancelled,
    /// A declaration was malformed, or an outbound request was reported. The
    /// run did not establish what it was asked to establish.
    Refused,
}

/// The run's outbound total: a sum of what was reported, which says when part
/// of it is unknown rather than quietly reading as zero.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutboundTotal {
    /// The requests actually reported, summed.
    pub reported: u32,
    /// True when at least one invoked check reported nothing either way.
    pub partly_unknown: bool,
}

impl OutboundTotal {
    /// Whether the run can honestly claim that nothing left this host.
    #[must_use]
    pub fn is_confirmed_none(self) -> bool {
        self.reported == 0 && !self.partly_unknown
    }
}

/// The whole answer for one run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Report {
    pub rows: Vec<Row>,
    /// Checks that did not settle, in declaration order.
    pub unfinished: Vec<String>,
    pub overall: Overall,
    /// What the harness reported, summed — not a claim of the kernel's own.
    pub external_requests: OutboundTotal,
    /// Children of this run, and only of this run, to reclaim.
    pub reclaim: Vec<String>,
}

/// A cancellation, with the moment it happened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cancellation {
    pub at_ms: u64,
}

/// Judge one run with no cancellation.
#[must_use]
pub fn run(checks: &[Check], budget: Budget, observations: &[Observation]) -> Report {
    run_cancelled(checks, budget, observations, None)
}

/// Judge one run, possibly cancelled partway.
///
/// The first observation for a check decides it: a slower answer arriving
/// afterwards never erases an earlier result, and an answer arriving after the
/// budget or the cancellation is not a result at all.
#[must_use]
pub fn run_cancelled(
    checks: &[Check],
    budget: Budget,
    observations: &[Observation],
    cancel: Option<Cancellation>,
) -> Report {
    let deadline = cancel.map_or(budget.limit_ms, |c| c.at_ms.min(budget.limit_ms));

    // First in-time observation per check id. Later ones are ignored, so a
    // slow duplicate cannot overwrite what was already settled.
    let mut seen: BTreeMap<&str, &Observation> = BTreeMap::new();
    for observation in observations {
        if observation.elapsed_ms > deadline {
            // Too late to be a result. It does not become one, and it does not
            // disturb a result already recorded for the same check.
            continue;
        }
        seen.entry(observation.id.as_str()).or_insert(observation);
    }

    let mut rows = Vec::with_capacity(checks.len());
    let mut unfinished = Vec::new();
    let mut reclaim = Vec::new();

    for check in checks {
        let row = judge(
            check,
            seen.get(check.id.as_str()).copied(),
            cancel,
            deadline,
        );
        if !matches!(row.status, Status::Complete) {
            // A refused label is never echoed, not even here.
            unfinished.push(row.id.clone());
        }
        rows.push(row);
    }

    // Only children this run owns, and only for checks that did not settle in
    // time, are named for reclaim. Nothing is signalled here.
    for observation in observations {
        if let Some(child) = &observation.owned_child {
            // A child label that is not a label is not reclaimed: the kernel
            // will not hand a path back to anybody.
            if !is_label(child) {
                continue;
            }
            let settled = seen
                .get(observation.id.as_str())
                .is_some_and(|o| o.outcome != Outcome::NoAnswer);
            if !settled && !reclaim.contains(child) {
                reclaim.push(child.clone());
            }
        }
    }

    // The outbound total is a sum of what was *reported*, and it says so when
    // any invoked check reported nothing either way.
    let mut reported = 0_u32;
    let mut partly_unknown = false;
    for (check, row) in checks.iter().zip(&rows) {
        if !row.invoked {
            continue;
        }
        match seen
            .get(check.id.as_str())
            .map_or(OutboundReport::NotReported, |o| o.outbound)
        {
            OutboundReport::Reported(n) => reported = reported.saturating_add(n),
            OutboundReport::ReportedNone => {}
            OutboundReport::NotReported => partly_unknown = true,
        }
    }

    let overall = overall_of(&rows, cancel.is_some());
    Report {
        rows,
        unfinished,
        overall,
        external_requests: OutboundTotal {
            reported,
            partly_unknown,
        },
        reclaim,
    }
}

/// One check's row.
fn judge(
    check: &Check,
    observation: Option<&Observation>,
    cancel: Option<Cancellation>,
    deadline: u64,
) -> Row {
    let row = |status, reason, elapsed_ms, next, invoked| Row {
        id: check.id.clone(),
        requirement: check.requirement,
        status,
        reason,
        elapsed_ms,
        next,
        invoked,
    };

    // 0. A harness-chosen id must be a label. The row keeps a fixed
    //    placeholder id so the offending value appears nowhere in the answer.
    if !is_label(&check.id) {
        return Row {
            id: "unnamed".to_string(),
            requirement: check.requirement,
            status: Status::Complete,
            reason: Reason::IdNotALabel,
            elapsed_ms: 0,
            next: Action::WithdrawDeclaration,
            invoked: false,
        };
    }

    // 1. A declaration outside the permitted vocabulary is refused outright.
    //    Nothing is invoked and nothing is attempted.
    if let Target::NotPermitted(what) = check.target {
        return row(
            Status::Complete,
            Reason::OutsidePermittedVocabulary(what),
            0,
            Action::WithdrawDeclaration,
            false,
        );
    }

    // 2. A checker that would have to download first is not invoked at all.
    //    The honest local finding is: not installed locally.
    if check.needs_external_download {
        return row(
            Status::Complete,
            Reason::LocalNotInstalled,
            0,
            Action::InstallLocally,
            false,
        );
    }

    let Some(observation) = observation else {
        // 3. Nothing came back in time.
        return if cancel.is_some() {
            row(
                Status::Cancelled,
                Reason::CancelledByCaller,
                deadline,
                Action::RetryAsNewRead,
                true,
            )
        } else {
            row(
                Status::TimedOut,
                Reason::Unconfirmed,
                deadline,
                Action::RetryAsNewRead,
                true,
            )
        };
    };

    let elapsed = observation.elapsed_ms;

    // An outbound request outranks whatever the check found: a status check
    // that reached the network has already broken the rule it was run under.
    if let OutboundReport::Reported(n) = observation.outbound {
        if n > 0 {
            return row(
                Status::Complete,
                Reason::OutboundRequestReported,
                elapsed,
                Action::WithdrawDeclaration,
                true,
            );
        }
    }
    // An owned child whose label is not a label taints the row: nothing can be
    // reclaimed for it, so the row cannot be called finished.
    if observation
        .owned_child
        .as_ref()
        .is_some_and(|c| !is_label(c))
    {
        return row(
            Status::Observed,
            Reason::ChildLabelNotALabel,
            elapsed,
            Action::RetryAsNewRead,
            true,
        );
    }
    // The check ran and nobody watched the network: unconfirmed, not zero.
    if observation.outbound == OutboundReport::NotReported {
        return row(
            Status::Observed,
            Reason::OutboundUnconfirmed,
            elapsed,
            Action::RetryAsNewRead,
            true,
        );
    }

    match observation.outcome {
        Outcome::Present => row(
            Status::Complete,
            Reason::LocallyInstalled,
            elapsed,
            Action::None,
            true,
        ),
        Outcome::Missing => row(
            Status::Complete,
            Reason::LocalNotInstalled,
            elapsed,
            Action::InstallLocally,
            true,
        ),
        Outcome::Broken => row(
            Status::Complete,
            Reason::LocalInstallBroken,
            elapsed,
            Action::RepairLocalInstall,
            true,
        ),
        Outcome::Unsupported => row(
            Status::Complete,
            Reason::FeatureUnsupported,
            elapsed,
            Action::NoneUnsupported,
            true,
        ),
        // Started, nothing useful came back: observed, not settled, and for a
        // required check never "passed".
        Outcome::NoAnswer => row(
            Status::Observed,
            Reason::Unconfirmed,
            elapsed,
            Action::RetryAsNewRead,
            true,
        ),
    }
}

/// The overall verdict. A required failure outranks a required unconfirmed;
/// an unsupported optional feature decides nothing.
fn overall_of(rows: &[Row], cancelled: bool) -> Overall {
    let required = || {
        rows.iter()
            .filter(|r| r.requirement == Requirement::Required)
    };
    // An outbound request or a malformed label refuses the whole run, required
    // or not: it says the run was not the thing it claimed to be.
    if rows.iter().any(|r| {
        matches!(
            r.reason,
            Reason::OutboundRequestReported | Reason::IdNotALabel | Reason::ChildLabelNotALabel
        )
    }) {
        return Overall::Refused;
    }
    if required().any(|r| {
        matches!(
            r.reason,
            Reason::LocalNotInstalled | Reason::LocalInstallBroken
        )
    }) {
        return Overall::Failed;
    }
    if required().any(|r| {
        matches!(
            r.reason,
            Reason::Unconfirmed
                | Reason::NotObserved
                | Reason::CancelledByCaller
                // A refused declaration leaves the required fact unknown; it
                // is not a local failure, and it is certainly not a pass.
                | Reason::OutsidePermittedVocabulary(_)
                // Nobody watched the network while a required check ran: the
                // run cannot claim the property it was supposed to hold.
                | Reason::OutboundUnconfirmed
        )
    }) {
        return if cancelled {
            Overall::Cancelled
        } else {
            Overall::Unconfirmed
        };
    }
    if cancelled {
        return Overall::Cancelled;
    }
    Overall::Ok
}
