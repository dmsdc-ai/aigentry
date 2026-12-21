//! transport.rs — pure in-memory Transport domain
//! (D01 capability judgement, D05 handoff transitions).
//!
//! The handoff half keeps the transition table, status codes and order of
//! checks measured from Telepty v0.11.4 `src/routes/coordination.js`, so an
//! existing caller sees unchanged semantics. The corrections the contracts
//! require — PATCH may not stand in for the claim proof, a state change is
//! driven only by the claiming session, and a replayed progress message is not
//! recorded twice — are opt-in per call site: `patch_legacy()` keeps the
//! measured behaviour, `patch()` applies them. Supplying `PatchRequest.owner`
//! is what proves the claim to `patch()`, not what switches the checks on.
//!
//! The D01 half judges each consumer path against its own declared version
//! range, from the daemon's own `/api/meta` answer rather than from a CLI
//! version string, and records disagreement instead of resolving it.
//!
//! This module performs no I/O: discovery and HTTP belong to the caller, which
//! hands the observation in as a `Probe`. No `unsafe`, no dependencies.

use std::collections::BTreeMap;

#[cfg(test)]
#[path = "transport_tests.rs"]
mod tests;

// ===========================================================================
// D05 — handoff
// ===========================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum HandoffStatus {
    Pending,
    Claimed,
    Executing,
    Completed,
    Failed,
}

impl HandoffStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            HandoffStatus::Pending => "pending",
            HandoffStatus::Claimed => "claimed",
            HandoffStatus::Executing => "executing",
            HandoffStatus::Completed => "completed",
            HandoffStatus::Failed => "failed",
        }
    }

    /// `None` for a status string the server has no concept of
    /// (`in_progress`, `cancelled`, …) — those must not be invented.
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "pending" => Some(HandoffStatus::Pending),
            "claimed" => Some(HandoffStatus::Claimed),
            "executing" => Some(HandoffStatus::Executing),
            "completed" => Some(HandoffStatus::Completed),
            "failed" => Some(HandoffStatus::Failed),
            _ => None,
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, HandoffStatus::Completed | HandoffStatus::Failed)
    }
}

/// A refusal carrying the measured HTTP code, so the adapter cannot collapse
/// 400 / 404 / 409 into one "error".
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rejected {
    pub http: u16,
    pub reason: String,
    /// Present on the 409 that the claim route returns.
    pub claimed_by: Option<String>,
}

impl Rejected {
    fn new(http: u16, reason: impl Into<String>) -> Self {
        Rejected {
            http,
            reason: reason.into(),
            claimed_by: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Message {
    pub text: String,
    /// Caller-supplied identity of this progress message, for D05-R replay
    /// detection. `None` = the caller offered no identity.
    pub id: Option<String>,
}

impl Message {
    pub fn new(text: &str) -> Self {
        Message {
            text: text.to_string(),
            id: None,
        }
    }
    pub fn with_id(text: &str, id: &str) -> Self {
        Message {
            text: text.to_string(),
            id: Some(id.to_string()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgressEntry {
    pub message: String,
    pub message_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Synthesis {
    pub tasks: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct Handoff {
    pub id: String,
    pub status: HandoffStatus,
    pub claimed_by: Option<String>,
    pub progress: Vec<ProgressEntry>,
    pub result: Option<String>,
    pub task_count: usize,
}

/// A PATCH body. `status` is a raw string because the wire carries strings the
/// server does not model, and those must be observable as rejections.
#[derive(Debug, Clone, Default)]
pub struct PatchRequest {
    pub status: Option<String>,
    pub message: Option<Message>,
    pub result: Option<String>,
    /// The caller's ownership proof (agent_session_id). Legacy ignores it.
    pub owner: Option<String>,
}

impl PatchRequest {
    pub fn status(s: &str) -> Self {
        PatchRequest {
            status: Some(s.to_string()),
            ..Default::default()
        }
    }
    pub fn message(m: Message) -> Self {
        PatchRequest {
            message: Some(m),
            ..Default::default()
        }
    }
    pub fn by(mut self, owner: &str) -> Self {
        self.owner = Some(owner.to_string());
        self
    }
    pub fn and_message(mut self, m: Message) -> Self {
        self.message = Some(m);
        self
    }
    pub fn and_result(mut self, r: &str) -> Self {
        self.result = Some(r.to_string());
        self
    }
}

/// The measured transition table (ch-handoff.log D05-CH-7).
pub fn allowed_targets(from: HandoffStatus) -> &'static [HandoffStatus] {
    match from {
        HandoffStatus::Pending => &[HandoffStatus::Claimed],
        HandoffStatus::Claimed => &[HandoffStatus::Executing, HandoffStatus::Failed],
        HandoffStatus::Executing => &[HandoffStatus::Completed, HandoffStatus::Failed],
        HandoffStatus::Completed | HandoffStatus::Failed => &[],
    }
}

/// Which PATCH policy a call opted into. Not public: a caller chooses by
/// calling `patch_legacy` or `patch`, so the choice is explicit at every site.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Policy {
    /// Measured Telepty v0.11.4 raw compatibility.
    Legacy,
    /// New local adapter with ownership proof and replay suppression.
    Strict,
}

#[derive(Debug, Default)]
pub struct HandoffStore {
    records: BTreeMap<String, Handoff>,
    seq: u64,
}

impl HandoffStore {
    pub fn new() -> Self {
        HandoffStore::default()
    }

    /// POST /api/handoff. 400 when synthesis is absent, else 201 + id.
    pub fn create(&mut self, synthesis: Option<Synthesis>) -> Result<String, Rejected> {
        let synthesis = match synthesis {
            Some(s) => s,
            None => return Err(Rejected::new(400, "synthesis is required")),
        };
        self.seq += 1;
        let id = format!("h{:04}", self.seq);
        self.records.insert(
            id.clone(),
            Handoff {
                id: id.clone(),
                status: HandoffStatus::Pending,
                claimed_by: None,
                progress: Vec::new(),
                result: None,
                task_count: synthesis.tasks.len(),
            },
        );
        Ok(id)
    }

    /// GET /api/handoff/:id.
    pub fn get(&self, id: &str) -> Result<&Handoff, Rejected> {
        self.records
            .get(id)
            .ok_or_else(|| Rejected::new(404, "Handoff not found"))
    }

    /// GET /api/handoff, optionally filtered. Ids in insertion order.
    pub fn list(&self, status: Option<HandoffStatus>) -> Vec<String> {
        self.records
            .values()
            .filter(|h| status.map(|s| h.status == s).unwrap_or(true))
            .map(|h| h.id.clone())
            .collect()
    }

    /// POST /api/handoff/:id/claim.
    ///
    /// Order of checks is measured, not assumed: 404, then 409 on a non-pending
    /// record, and only then the 400 for a missing `agent_session_id`
    /// (ch-handoff.log D05-B-4 vs D05-B-5).
    pub fn claim(
        &mut self,
        id: &str,
        agent_session_id: Option<&str>,
    ) -> Result<HandoffStatus, Rejected> {
        let record = self
            .records
            .get_mut(id)
            .ok_or_else(|| Rejected::new(404, "Handoff not found"))?;

        if record.status != HandoffStatus::Pending {
            return Err(Rejected {
                http: 409,
                reason: format!("Handoff already {}", record.status.as_str()),
                claimed_by: record.claimed_by.clone(),
            });
        }

        let agent = match agent_session_id {
            Some(a) if !a.is_empty() => a,
            _ => return Err(Rejected::new(400, "agent_session_id is required")),
        };

        record.status = HandoffStatus::Claimed;
        record.claimed_by = Some(agent.to_string());
        Ok(record.status)
    }

    /// PATCH /api/handoff/:id — **legacy policy**, the measured Telepty
    /// v0.11.4 behaviour, bit for bit:
    ///
    /// * an empty `status` string is treated as "no status field" (JS truthiness);
    /// * a rejected transition returns 400 and drops `message`/`result` with it;
    /// * `pending -> claimed` is permitted and `owner` is never consulted —
    ///   PATCH confers and checks no ownership (`PATCH_CONFERS_OWNERSHIP = false`);
    /// * a message is appended unconditionally, with no replay detection
    ///   (`MESSAGE_REPLAY_IS_DEDUPLICATED = false`).
    ///
    /// This is what every existing external route calls. It must not change.
    pub fn patch_legacy(&mut self, id: &str, req: PatchRequest) -> Result<HandoffStatus, Rejected> {
        self.patch_with(id, req, Policy::Legacy)
    }

    /// PATCH /api/handoff/:id — **strict policy**, the new local opt-in
    /// adapter. Same wire shape, two corrections the contracts require:
    ///
    /// * `pending -> claimed` is refused 409: a claim needs the proof only the
    ///   claim route carries, and a status PATCH cannot stand in for it
    ///   (D05 경계). An `owner` cannot rescue it — a pending record has no
    ///   `claimed_by` for any owner to match.
    /// * a state-changing status is driven only by the claiming session: an
    ///   `owner` that does not match is refused 409, and so is an omitted
    ///   `owner` — otherwise leaving the proof out would bypass the check.
    ///   The refusal is atomic: no `message` or `result` is recorded with it.
    ///   A record claimed through `patch_legacy` has no `claimed_by`, so no
    ///   caller can prove it; it is driven through the claim route or not at
    ///   all. An `owner` on a non-state-changing call is still verified.
    /// * a `message` whose id is already in `progress` is not appended a second
    ///   time, so a lost-response replay is idempotent (D05-R).
    ///
    /// Reaching this policy is opt-in at the call site. No external route is
    /// routed here, so the system boundary stays backwards compatible.
    pub fn patch(&mut self, id: &str, req: PatchRequest) -> Result<HandoffStatus, Rejected> {
        self.patch_with(id, req, Policy::Strict)
    }

    fn patch_with(
        &mut self,
        id: &str,
        req: PatchRequest,
        policy: Policy,
    ) -> Result<HandoffStatus, Rejected> {
        let strict = policy == Policy::Strict;
        let record = self
            .records
            .get_mut(id)
            .ok_or_else(|| Rejected::new(404, "Handoff not found"))?;

        if strict && req.status.as_deref() == Some(HandoffStatus::Claimed.as_str()) {
            // A claim needs the proof only the claim route carries. A pending
            // record has no `claimed_by`, so no `owner` can establish it here.
            return Err(Rejected {
                http: 409,
                reason: format!(
                    "claiming handoff {id} requires the claim route, not a status PATCH"
                ),
                claimed_by: record.claimed_by.clone(),
            });
        }

        // Strict proof gate. A state-changing status needs the claiming
        // session, so omitting `owner` is not a way around the check; an
        // `owner` supplied on any other call is still verified. This runs
        // before the transition check and before anything is written, so a
        // refusal leaves the record exactly as it was.
        if strict && (req.status.as_deref().is_some_and(|s| !s.is_empty()) || req.owner.is_some()) {
            let claimant = record.claimed_by.as_deref().filter(|c| !c.is_empty());
            let proven = match (req.owner.as_deref().filter(|o| !o.is_empty()), claimant) {
                (Some(owner), Some(claimant)) => owner == claimant,
                _ => false,
            };
            if !proven {
                let reason = match (req.owner.as_deref(), claimant) {
                    (None, _) => format!("handoff {id} may only be driven by its claiming session"),
                    (Some(owner), None) => {
                        format!("handoff {id} has no claiming session for {owner} to prove")
                    }
                    (Some(owner), Some(_)) => format!("{owner} does not own handoff {id}"),
                };
                return Err(Rejected {
                    http: 409,
                    reason,
                    claimed_by: record.claimed_by.clone(),
                });
            }
        }

        if let Some(raw) = req.status.as_deref().filter(|s| !s.is_empty()) {
            let target = HandoffStatus::parse(raw);
            let permitted = target
                .map(|t| allowed_targets(record.status).contains(&t))
                .unwrap_or(false);
            if !permitted {
                return Err(Rejected::new(
                    400,
                    format!("Invalid transition: {} -> {}", record.status.as_str(), raw),
                ));
            }
            record.status = target.expect("permitted implies a modelled status");
        }

        if let Some(message) = req.message.filter(|m| !m.text.is_empty()) {
            // An identified message is recorded at most once; an unidentified
            // one cannot be told apart from a genuine repeat, so it appends.
            let already_recorded = strict
                && message.id.as_deref().is_some_and(|id| {
                    record
                        .progress
                        .iter()
                        .any(|p| p.message_id.as_deref() == Some(id))
                });
            if !already_recorded {
                record.progress.push(ProgressEntry {
                    message: message.text,
                    message_id: message.id,
                });
            }
        }

        if let Some(result) = req.result.filter(|r| !r.is_empty()) {
            record.result = Some(result);
        }

        Ok(record.status)
    }
}

// ===========================================================================
// D01 — capability judgement
// ===========================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Support {
    Supported,
    Unsupported,
    /// D01: "중단된 응답은 미확인이다" — never collapse this into Unsupported.
    Unknown,
}

/// The two execution paths that check Telepty, each with its own requirement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Consumer {
    /// HUB bundle declaration, `^0.8.5` (03-sources.md S1).
    Hub,
    /// ORC `bin/init/cli.mjs`, minimum 0.11.1 (03-sources.md S2).
    Orchestrator,
}

/// What a verdict was derived from. A verdict with no basis is not a judgement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Basis {
    NoObservation,
    CliVersionOnly,
    DaemonMeta,
}

#[derive(Debug, Clone)]
pub struct DaemonMeta {
    pub version: String,
    pub generation: u64,
    /// Verbs the daemon actually advertises on /api/meta.
    pub verbs: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct Probe {
    /// Version printed by the discovered CLI binary.
    pub cli_version: Option<String>,
    /// `None` = /api/meta was not answered (binary found, service down).
    pub daemon_meta: Option<DaemonMeta>,
}

#[derive(Debug, Clone, Copy)]
pub struct Action {
    pub name: &'static str,
    pub required_verbs: &'static [&'static str],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verdict {
    pub consumer: Consumer,
    pub support: Support,
    pub basis: Basis,
}

#[derive(Debug, Clone)]
pub struct CapabilityReport {
    pub verdicts: Vec<Verdict>,
    /// True when the consumers disagree about the same observation.
    pub conflict: bool,
    /// Required verbs the observation did not establish.
    pub missing_verbs: Vec<String>,
    /// Generation of the daemon this report was derived from, when one
    /// answered. A later report carrying a different generation means the
    /// judgement must be made again (D01-R).
    pub observed_generation: Option<u64>,
    /// The discovered CLI version this report was derived from, if any.
    pub cli_version: Option<String>,
    /// The version the judgement rests on — the daemon's own, when it
    /// answered. Recorded so the caller can show what it was read from.
    pub observed_version: Option<String>,
}

impl CapabilityReport {
    pub fn support_for(&self, consumer: Consumer) -> Support {
        self.verdicts
            .iter()
            .find(|v| v.consumer == consumer)
            .map(|v| v.support)
            .unwrap_or(Support::Unknown)
    }

    pub fn basis_for(&self, consumer: Consumer) -> Basis {
        self.verdicts
            .iter()
            .find(|v| v.consumer == consumer)
            .map(|v| v.basis)
            .unwrap_or(Basis::NoObservation)
    }

    /// An action runs only when every consumer path says Supported, the paths
    /// agree, and every required verb was observed. A conflicted or incomplete
    /// judgement enables nothing (D01-CH, D01-X).
    pub fn enabled(&self) -> bool {
        !self.verdicts.is_empty()
            && !self.conflict
            && self.missing_verbs.is_empty()
            && self
                .verdicts
                .iter()
                .all(|v| v.support == Support::Supported)
    }

    /// Per-consumer activation, for a caller that selects exactly one
    /// execution path. `enabled()` stays the aggregate: HUB `^0.8.5` and ORC
    /// `>=0.11.1` are disjoint, so it can never say yes — deliberately, since
    /// no single daemon serves both. This answers the narrower question
    /// without resolving the disagreement: the other consumer's verdict and
    /// `conflict` are untouched.
    ///
    /// Yes requires all three, never a version string alone (D01-N):
    /// a discovered CLI whose version satisfies this consumer, a daemon whose
    /// own `/api/meta` version satisfies it, and every required verb observed
    /// (D01-X). `basis_for` and `observed_generation` carry the evidence the
    /// caller must recheck after a disconnect (D01-R).
    pub fn enabled_for(&self, consumer: Consumer) -> bool {
        self.support_for(consumer) == Support::Supported
            && self.basis_for(consumer) == Basis::DaemonMeta
            && self.missing_verbs.is_empty()
            && self.observed_generation.is_some()
            && stable_and_satisfies(consumer, self.cli_version.as_deref())
            && stable_and_satisfies(consumer, self.observed_version.as_deref())
    }
}

pub fn parse_version(v: &str) -> Option<(u64, u64, u64)> {
    let mut parts = v.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.split(['-', '+']).next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// Does `version` satisfy this consumer's declared requirement?
/// Pure semver arithmetic — this part the legacy paths do have.
pub fn satisfies(consumer: Consumer, version: &str) -> bool {
    let v = match parse_version(version) {
        Some(v) => v,
        None => return false,
    };
    match consumer {
        // ^0.8.5 — a caret on a 0.x base is locked to that minor.
        Consumer::Hub => v.0 == 0 && v.1 == 8 && v >= (0, 8, 5),
        Consumer::Orchestrator => v >= (0, 11, 1),
    }
}

/// A version string that is not an unambiguous stable `x.y.z` release —
/// a prerelease, build-tagged or unparseable string. Such a string states no
/// release this consumer's declared range can be checked against, so it must
/// not be read as the stable release it resembles.
pub fn is_stable_release(version: &str) -> bool {
    !version.contains(['-', '+']) && parse_version(version).is_some()
}

/// `Some(version)` that is both an unambiguous stable release and inside this
/// consumer's declared range. `None` (nothing observed) is never a yes.
fn stable_and_satisfies(consumer: Consumer, version: Option<&str>) -> bool {
    version.is_some_and(|v| is_stable_release(v) && satisfies(consumer, v))
}

/// Capability judgement for one action.
///
/// Each consumer path is judged on its own declared requirement, and a verdict
/// is only as strong as the observation it rests on:
///
/// * nothing discovered  → Unsupported / NoObservation — enables nothing;
/// * CLI found, /api/meta unanswered → Unknown / NoObservation. "중단된 응답은
///   미확인이다" (D01-B): installed is not running, and a verdict must never
///   rest on the version string alone (D01 TDD note);
/// * /api/meta answered  → DaemonMeta. The daemon's own version decides each
///   consumer's range, and the action's `required_verbs` must all be
///   advertised (D01-X).
///
/// Disagreement between the two paths over one observation is recorded as a
/// conflict rather than resolved (D01-CH).
pub fn capability_report(probe: &Probe, action: &Action) -> CapabilityReport {
    const CONSUMERS: [Consumer; 2] = [Consumer::Hub, Consumer::Orchestrator];

    let (observed_version, basis) = match (&probe.cli_version, &probe.daemon_meta) {
        // A live daemon answers for itself; the CLI string is not the service.
        (_, Some(meta)) => (Some(meta.version.as_str()), Basis::DaemonMeta),
        // Binary present, service down: 설치됨 vs 서비스 중단 stay separate.
        (Some(_), None) => (None, Basis::NoObservation),
        (None, None) => (None, Basis::NoObservation),
    };

    let missing_verbs: Vec<String> = match &probe.daemon_meta {
        Some(meta) => action
            .required_verbs
            .iter()
            .filter(|required| !meta.verbs.iter().any(|v| v == *required))
            .map(|v| v.to_string())
            .collect(),
        None => Vec::new(),
    };

    let verdicts: Vec<Verdict> = CONSUMERS
        .iter()
        .map(|&consumer| {
            let support = match observed_version {
                None if probe.cli_version.is_some() => Support::Unknown,
                None => Support::Unsupported,
                // A daemon answer with no discovered CLI establishes no
                // consumer path: this side has nothing to run.
                Some(_) if probe.cli_version.is_none() => Support::Unsupported,
                Some(version) => {
                    if satisfies(consumer, version) && missing_verbs.is_empty() {
                        Support::Supported
                    } else {
                        Support::Unsupported
                    }
                }
            };
            Verdict {
                consumer,
                support,
                basis,
            }
        })
        .collect();

    let conflict = verdicts.iter().any(|v| v.support != verdicts[0].support);

    CapabilityReport {
        verdicts,
        conflict,
        missing_verbs,
        observed_generation: probe.daemon_meta.as_ref().map(|m| m.generation),
        cli_version: probe.cli_version.clone(),
        observed_version: observed_version.map(|v| v.to_string()),
    }
}
