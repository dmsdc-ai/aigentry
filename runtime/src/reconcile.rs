//! C09 — failure reconciliation and resume, offline kernel.
//!
//! A deterministic, typed, in-memory coordinator. It answers one question:
//! given the evidence collected about an interrupted attempt, *what may be
//! concluded* — and in particular, whether a next attempt may be created.
//!
//! Scope, deliberately narrow (see `Reconcile.md`):
//!
//! * No process control, no I/O, no store, no network, no clock. Nothing here
//!   starts, stops or inspects a worker; it only reads evidence it was handed.
//! * No wire dispatch. This module is not reachable from `lib::route` yet.
//! * No authority is manufactured: a cancellation is only honoured because the
//!   caller presented one, never inferred.
//!
//! The contract distinctions this kernel must keep apart (C09 경계와 호환):
//! delivery, semantic receipt, verified result, durable checkpoint (G06), a
//! live worker, cancellation/revocation, and "the previous writer stopped and
//! its output is preserved". A timeout, or an absence of records, is never
//! upgraded into permission to run again.

#![allow(clippy::module_name_repetitions)]

use std::collections::BTreeMap;

// ---------------------------------------------------------------------------
// Identities — exact bytes preserved, as C01 requires of task and attempt ids.
// ---------------------------------------------------------------------------

/// An attempt id. The bytes are kept verbatim; no normalisation.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct AttemptId(pub String);

/// A durable checkpoint identity (G06 "마지막 영속 단계"의 대상 정체성).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CheckpointId(pub String);

/// A reconciling coordinator. C09 allows exactly one per attempt.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CoordinatorId(pub String);

impl AttemptId {
    pub fn new(raw: &str) -> Self {
        AttemptId(raw.to_string())
    }
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl CheckpointId {
    pub fn new(raw: &str) -> Self {
        CheckpointId(raw.to_string())
    }
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl CoordinatorId {
    pub fn new(raw: &str) -> Self {
        CoordinatorId(raw.to_string())
    }
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

// ---------------------------------------------------------------------------
// G06 — the persisted stage ladder.
// ---------------------------------------------------------------------------

/// The last *durably persisted* stage of an interrupted job (G06 전이).
///
/// Ordering is the ladder itself: `Prepared < InputVerified < …`. It records
/// what has been persisted, never what is currently happening.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Stage {
    /// Prerequisites assembled; nothing published.
    Prepared,
    /// Inputs re-validated against the recorded binding.
    InputVerified,
    /// The staged (temporary) result was verified.
    StagedResultVerified,
    /// The publish write happened, but persistence was not yet confirmed.
    Published,
    /// Publication confirmed durable.
    PersistConfirmed,
}

impl Stage {
    /// Whether data has already been committed to the publish target. Past
    /// this point G06 forbids undoing committed data on cancellation.
    pub fn is_published(self) -> bool {
        self >= Stage::Published
    }
}

// ---------------------------------------------------------------------------
// Evidence — the only input. Each variant is a *different kind of fact*; the
// whole point of C09 is that they are not interchangeable.
// ---------------------------------------------------------------------------

/// One collected ground. Collection is separate from reconciliation (C09 TDD:
/// "증거 수집과 조정을 분리한다"); this type carries no behaviour.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum Evidence {
    /// The request left the sender. Delivery only — it says nothing about
    /// whether the worker understood or ran it.
    Delivered { request_id: String },
    /// The worker semantically acknowledged *this* request id. Distinct from
    /// delivery: an ACK is an independent record (C09-CH).
    Received { request_id: String },
    /// A result reference whose contents were verified against the stored
    /// response. `durable` is false when the result was seen but its storage
    /// was never confirmed — C01 forbids reporting success before that.
    VerifiedResult { result_ref: String, durable: bool },
    /// A durably persisted checkpoint and the stage it attests.
    DurableCheckpoint {
        checkpoint: CheckpointId,
        stage: Stage,
    },
    /// The worker process is observed alive. `progress_only` marks the C09-B
    /// case: progress is visible but no outcome has been recorded.
    LiveWorker { progress_only: bool },
    /// The user cancelled, or the request was revoked. Presented by the
    /// caller; never inferred from silence.
    Cancelled,
    /// The previous writer is confirmed stopped. `output_preserved` must hold
    /// before a next attempt may be created (C09 상태와 복구).
    PriorWriterStopped { output_preserved: bool },
    /// A deadline elapsed. Carries no information about execution, and can
    /// never on its own authorise a rerun or a resend.
    Timeout,
    /// An operator explicitly authorised a retry, naming the attempt.
    ExplicitRetryAuthorized { attempt: AttemptId },
}

/// What the collected checkpoints say, taken together rather than one at a
/// time. Derived deterministically from the whole set, never from its order.
#[derive(Debug, Clone, PartialEq, Eq)]
enum CheckpointScope<'a> {
    /// No durable checkpoint was collected.
    Absent,
    /// Exactly one identity at the most advanced stage.
    Single(&'a CheckpointId, Stage),
    /// Several *different* identities tied at the most advanced stage. Sorted.
    Conflict {
        stage: Stage,
        ids: Vec<&'a CheckpointId>,
    },
}

impl CheckpointScope<'_> {
    /// The attested stage, if any checkpoint was collected at all. A conflict
    /// still has a stage: the identities disagree, the ladder position does not.
    fn stage(&self) -> Option<Stage> {
        match self {
            CheckpointScope::Absent => None,
            CheckpointScope::Single(_, stage) | CheckpointScope::Conflict { stage, .. } => {
                Some(*stage)
            }
        }
    }
}

/// Everything known about one interrupted attempt.
///
/// Deliberately a plain collection: it accumulates grounds and answers typed
/// questions about them, but reaches no conclusion. Duplicate grounds are kept
/// — re-collecting the same fact must not change any verdict.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct EvidenceSet {
    grounds: Vec<Evidence>,
}

impl EvidenceSet {
    pub fn new() -> Self {
        EvidenceSet::default()
    }

    /// Builder-style collection, so a case reads as the facts it states.
    #[must_use]
    pub fn with(mut self, ground: Evidence) -> Self {
        self.grounds.push(ground);
        self
    }

    pub fn push(&mut self, ground: Evidence) {
        self.grounds.push(ground);
    }

    /// The grounds as collected, in collection order.
    pub fn grounds(&self) -> &[Evidence] {
        &self.grounds
    }

    pub fn is_empty(&self) -> bool {
        self.grounds.is_empty()
    }

    /// A verified result that is also confirmed stored. An unverified or
    /// non-durable result is not one.
    fn durable_result(&self) -> Option<&str> {
        self.grounds.iter().find_map(|g| match g {
            Evidence::VerifiedResult {
                result_ref,
                durable: true,
            } => Some(result_ref.as_str()),
            _ => None,
        })
    }

    fn cancelled(&self) -> bool {
        self.grounds
            .iter()
            .any(|g| matches!(g, Evidence::Cancelled))
    }

    /// A live worker showing progress only — no outcome recorded.
    fn live_worker_in_progress(&self) -> bool {
        self.grounds.iter().any(|g| {
            matches!(
                g,
                Evidence::LiveWorker {
                    progress_only: true
                }
            )
        })
    }

    fn live_worker(&self) -> bool {
        self.grounds
            .iter()
            .any(|g| matches!(g, Evidence::LiveWorker { .. }))
    }

    /// What the durable checkpoints attest, as a whole.
    ///
    /// Reading only the first or last match made the answer depend on
    /// collection order, which contradicts this type's own promise that
    /// re-collecting facts changes no verdict. Every checkpoint is considered,
    /// and identities tied at the most advanced stage are reported as a
    /// conflict rather than silently tie-broken.
    fn checkpoint_scope(&self) -> CheckpointScope<'_> {
        let mut best: Option<Stage> = None;
        for ground in &self.grounds {
            if let Evidence::DurableCheckpoint { stage, .. } = ground {
                if best.is_none_or(|b| *stage > b) {
                    best = Some(*stage);
                }
            }
        }
        let Some(stage) = best else {
            return CheckpointScope::Absent;
        };
        // Sorted and deduplicated, so the same facts in any order give the
        // same answer, and one checkpoint reported twice stays one checkpoint.
        let mut ids: Vec<&CheckpointId> = self
            .grounds
            .iter()
            .filter_map(|g| match g {
                Evidence::DurableCheckpoint {
                    checkpoint,
                    stage: s,
                } if *s == stage => Some(checkpoint),
                _ => None,
            })
            .collect();
        ids.sort_unstable();
        ids.dedup();
        match ids.len() {
            1 => CheckpointScope::Single(ids[0], stage),
            _ => CheckpointScope::Conflict { stage, ids },
        }
    }

    /// Whether the previous writer is confirmed stopped, and whether its output
    /// is confirmed preserved.
    ///
    /// **Fails closed.** One report that the output did not survive outweighs
    /// any number of reports that it did: contradictory evidence about whether
    /// committed data is still there must never authorise another writer, which
    /// is exactly the erroneous resumption C09 exists to prevent.
    fn prior_writer_stopped(&self) -> Option<bool> {
        let mut seen_stopped = false;
        for ground in &self.grounds {
            if let Evidence::PriorWriterStopped { output_preserved } = ground {
                if !output_preserved {
                    return Some(false);
                }
                seen_stopped = true;
            }
        }
        seen_stopped.then_some(true)
    }

    /// True when some request was delivered but no receipt records *that same*
    /// request id. Delivery of one id is not receipt of another.
    fn delivered_without_receipt(&self) -> bool {
        let received: Vec<&str> = self
            .grounds
            .iter()
            .filter_map(|g| match g {
                Evidence::Received { request_id } => Some(request_id.as_str()),
                _ => None,
            })
            .collect();
        self.grounds.iter().any(|g| match g {
            Evidence::Delivered { request_id } => !received.contains(&request_id.as_str()),
            _ => false,
        })
    }

    fn explicit_retry_for(&self, attempt: &AttemptId) -> bool {
        self.grounds.iter().any(|g| match g {
            Evidence::ExplicitRetryAuthorized { attempt: a } => a == attempt,
            _ => false,
        })
    }

    /// Whether anything at all bears on whether the work ran.
    fn has_execution_signal(&self) -> bool {
        self.grounds.iter().any(|g| {
            matches!(
                g,
                Evidence::Received { .. }
                    | Evidence::VerifiedResult { .. }
                    | Evidence::DurableCheckpoint { .. }
                    | Evidence::LiveWorker { .. }
            )
        })
    }

    /// Only timeouts, and nothing that bears on execution.
    fn timeout_only(&self) -> bool {
        !self.grounds.is_empty()
            && self
                .grounds
                .iter()
                .all(|g| matches!(g, Evidence::Timeout | Evidence::Delivered { .. }))
            && self.grounds.iter().any(|g| matches!(g, Evidence::Timeout))
    }
}

// ---------------------------------------------------------------------------
// Verdicts.
// ---------------------------------------------------------------------------

/// Why the evidence does not support any conclusion. C09-X: an honest "not
/// known" is a result, and it must not be converted into a repeated write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Insufficient {
    /// Nothing was collected at all.
    NoEvidence,
    /// Delivered, but no receipt for that request id and no outcome: whether
    /// it ran is unknown.
    DeliveredWithoutReceipt,
    /// A deadline elapsed and nothing else. Never grounds for a rerun.
    TimeoutOnly,
    /// Receipt exists, but neither an outcome nor a checkpoint followed.
    ReceivedWithoutOutcome,
}

/// Why a resume is refused even though progress exists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Blocked {
    /// The previous writer is not confirmed stopped; a second writer on the
    /// same output is forbidden.
    PriorWriterNotStopped,
    /// The previous writer stopped but its output is *not* confirmed
    /// preserved, so the next attempt could overwrite committed data.
    OutputNotPreserved,
}

/// The reconciliation outcome for one attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    /// C09-N: a stored response and verified completion evidence agree, so the
    /// completed state is restored without any new execution.
    AlreadyComplete { result_ref: String },
    /// C09-B: the worker is alive with progress evidence — reattach.
    Reattach,
    /// A next attempt may be created, resuming from this persisted stage.
    ResumeGranted {
        checkpoint: CheckpointId,
        from_stage: Stage,
    },
    /// G06: the publish write happened but persistence was never confirmed.
    /// Neither success nor failure may be asserted; a human confirms.
    PublishConfirmationRequired { checkpoint: CheckpointId },
    /// An operator explicitly authorised a retry of this attempt. Distinct
    /// from [`Verdict::ResumeGranted`]: there is no checkpoint to resume from,
    /// the authority is human, and it is recorded as such.
    RetryAuthorized,
    /// Cancellation or revocation outranks automatic resume. Published data is
    /// reported, never rolled back, and nothing is retried.
    CancelledNoResume { published_preserved: bool },
    /// Progress exists but resuming is refused.
    BlockedResume { reason: Blocked },
    /// Two or more *different* checkpoint identities are attested at the same,
    /// equally advanced stage. Refused explicitly rather than tie-broken: the
    /// evidence does not say which target the next attempt would write, and
    /// picking one would invent an authority no ground supports. `ids` is
    /// sorted, so the refusal is identical whatever order they arrived in.
    ConflictingCheckpointIdentities {
        stage: Stage,
        ids: Vec<CheckpointId>,
    },
    /// C09-X: the evidence does not determine anything.
    EvidenceInsufficient { reason: Insufficient },
}

/// A verdict together with what it permits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Judgement {
    pub verdict: Verdict,
    /// How many *additional* workers this verdict authorises. C09-B pins this
    /// to zero; only a granted resume or an explicit retry can make it one.
    pub extra_workers: usize,
    /// Whether a next attempt may be created for this interruption point.
    pub may_create_next_attempt: bool,
    /// The grounds the verdict actually rests on, in collection order.
    pub grounds: Vec<Evidence>,
}

/// Reconcile one interrupted attempt from its collected evidence.
///
/// Pure: the same evidence always yields the same judgement, and nothing
/// outside the arguments is consulted.
pub fn judge(attempt: &AttemptId, evidence: &EvidenceSet) -> Judgement {
    let verdict = decide(attempt, evidence);
    // Permission is derived from the verdict, never passed in alongside it, so
    // no caller can hold a "resume" flag that the verdict does not support.
    let may_create_next_attempt = matches!(
        verdict,
        Verdict::ResumeGranted { .. } | Verdict::RetryAuthorized
    );
    Judgement {
        verdict,
        extra_workers: usize::from(may_create_next_attempt),
        may_create_next_attempt,
        grounds: evidence.grounds().to_vec(),
    }
}

/// The decision ladder. Order is the contract: each rung is checked only once
/// every stronger fact above it has been ruled out.
fn decide(attempt: &AttemptId, ev: &EvidenceSet) -> Verdict {
    if ev.is_empty() {
        return Verdict::EvidenceInsufficient {
            reason: Insufficient::NoEvidence,
        };
    }

    // 1. C09-N. A verified *and* durably stored result is settled history;
    //    C01 forbids amending a terminal record, so a later cancellation does
    //    not undo it. No new execution follows.
    if let Some(result_ref) = ev.durable_result() {
        return Verdict::AlreadyComplete {
            result_ref: result_ref.to_string(),
        };
    }

    let checkpoint = ev.checkpoint_scope();

    // 2. Cancellation and revocation outrank automatic resume (C09 경계).
    //    Already-published data is reported, never rolled back (G06-R).
    if ev.cancelled() {
        return Verdict::CancelledNoResume {
            published_preserved: checkpoint.stage().is_some_and(Stage::is_published),
        };
    }

    // 3. C09-B. A worker is still alive: reattach to it. Creating another
    //    worker here would duplicate the very execution C09 exists to avoid.
    if ev.live_worker_in_progress() || ev.live_worker() {
        return Verdict::Reattach;
    }

    // 4. G06. The publish write landed but persistence was never confirmed.
    //    Neither success nor failure may be asserted from here.
    // 4a. Identities tied at the most advanced stage are refused outright. No
    //     resume can be authorised when the evidence does not say which target
    //     it would write, and choosing one would manufacture that authority.
    if let CheckpointScope::Conflict { stage, ids } = &checkpoint {
        return Verdict::ConflictingCheckpointIdentities {
            stage: *stage,
            ids: ids.iter().map(|id| (*id).clone()).collect(),
        };
    }

    if let CheckpointScope::Single(id, stage) = checkpoint {
        if stage == Stage::Published {
            return Verdict::PublishConfirmationRequired {
                checkpoint: id.clone(),
            };
        }
        // 5. A next attempt may be created only once the previous writer is
        //    confirmed stopped and its output confirmed preserved.
        return match ev.prior_writer_stopped() {
            None => Verdict::BlockedResume {
                reason: Blocked::PriorWriterNotStopped,
            },
            Some(false) => Verdict::BlockedResume {
                reason: Blocked::OutputNotPreserved,
            },
            Some(true) => Verdict::ResumeGranted {
                checkpoint: id.clone(),
                from_stage: stage,
            },
        };
    }

    // 6. Human authority can grant what evidence cannot — for this attempt
    //    only. An authorisation naming another attempt is not ours.
    if ev.explicit_retry_for(attempt) {
        return Verdict::RetryAuthorized;
    }

    // 7. C09-X. Nothing above held: name what is missing and stop. A timeout
    //    is reported as a timeout, not as a licence to write again.
    let reason = if ev.timeout_only() {
        Insufficient::TimeoutOnly
    } else if ev.delivered_without_receipt() {
        Insufficient::DeliveredWithoutReceipt
    } else if ev.has_execution_signal() {
        Insufficient::ReceivedWithoutOutcome
    } else {
        Insufficient::NoEvidence
    };
    Verdict::EvidenceInsufficient { reason }
}

// ---------------------------------------------------------------------------
// The coordinator registry — C09-R: one coordinator per interruption point.
// ---------------------------------------------------------------------------

/// The point being reconciled: an attempt, at a specific checkpoint when one
/// is known. Two coordinators that name the same pair are contending.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ClaimKey {
    pub attempt: AttemptId,
    pub checkpoint: Option<CheckpointId>,
}

impl ClaimKey {
    pub fn new(attempt: AttemptId, checkpoint: Option<CheckpointId>) -> Self {
        ClaimKey {
            attempt,
            checkpoint,
        }
    }
}

/// The answer to a claim request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Claim {
    /// This caller now owns the reconciliation of that point.
    Granted,
    /// Already owned. The holder is named so the loser can wait rather than
    /// act; a re-claim by the holder itself is `Granted` again (idempotent).
    Held { holder: CoordinatorId },
}

/// Exclusive, in-memory ownership of interruption points.
///
/// Deterministic and first-come in call order: no clock, no lease, no
/// expiry — a lease would need a clock this module refuses to guess at.
#[derive(Debug, Clone, Default)]
pub struct Registry {
    owners: BTreeMap<ClaimKey, CoordinatorId>,
}

impl Registry {
    pub fn new() -> Self {
        Registry::default()
    }

    /// Claim a point. Idempotent for the current holder.
    pub fn claim(&mut self, key: ClaimKey, who: &CoordinatorId) -> Claim {
        match self.owners.get(&key) {
            Some(holder) if holder == who => Claim::Granted,
            Some(holder) => Claim::Held {
                holder: holder.clone(),
            },
            None => {
                self.owners.insert(key, who.clone());
                Claim::Granted
            }
        }
    }

    /// Who, if anyone, owns that point.
    pub fn holder(&self, key: &ClaimKey) -> Option<&CoordinatorId> {
        self.owners.get(key)
    }

    /// Release a point — only its holder may.
    pub fn release(&mut self, key: &ClaimKey, who: &CoordinatorId) -> bool {
        if self.owners.get(key) == Some(who) {
            self.owners.remove(key);
            return true;
        }
        false
    }
}

/// A claim and the judgement made under it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reconciliation {
    pub claim: Claim,
    pub judgement: Judgement,
}

/// The single point a conflicted identity set claims.
///
/// Length-prefixed rather than joined on a separator: no byte can be chosen
/// that an id may not itself contain, so `["ab","c"]` and `["a","bc"]` would
/// collide under any plain join and two unrelated conflicts would share one
/// claim. The ids arrive already sorted and deduplicated, so the encoding is a
/// function of the set alone.
fn conflict_key(ids: &[&CheckpointId]) -> CheckpointId {
    let mut key = String::from("conflict:");
    for id in ids {
        key.push_str(&id.as_str().len().to_string());
        key.push(':');
        key.push_str(id.as_str());
    }
    CheckpointId(key)
}

/// Claim the interruption point, then judge it.
///
/// A caller that does not hold the point still receives the judgement — the
/// evidence is a fact and reading it harms nothing — but it is never permitted
/// to create the next attempt or add a worker. That is what makes C09-R hold:
/// both coordinators may conclude "resumable", only the owner may act.
pub fn reconcile(
    registry: &mut Registry,
    who: &CoordinatorId,
    attempt: &AttemptId,
    evidence: &EvidenceSet,
) -> Reconciliation {
    // The claimed point must be a function of the facts, not of the order they
    // were collected in: two coordinators holding the same evidence shuffled
    // differently have to contend for the *same* key, or both would be granted
    // and C09-R would not hold. A conflicted identity set claims one canonical
    // point covering all of its identities.
    let checkpoint = match evidence.checkpoint_scope() {
        CheckpointScope::Absent => None,
        CheckpointScope::Single(id, _) => Some(id.clone()),
        CheckpointScope::Conflict { ids, .. } => Some(conflict_key(&ids)),
    };
    let claim = registry.claim(ClaimKey::new(attempt.clone(), checkpoint), who);
    let mut judgement = judge(attempt, evidence);
    if claim != Claim::Granted {
        judgement.may_create_next_attempt = false;
        judgement.extra_workers = 0;
    }
    Reconciliation { claim, judgement }
}

// ---------------------------------------------------------------------------
// Unit checks. Behavioural: every case asserts a verdict this kernel computes
// from evidence, never the mere existence of a symbol.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn attempt() -> AttemptId {
        AttemptId::new("attempt-α-01")
    }

    fn delivered() -> Evidence {
        Evidence::Delivered {
            request_id: "req-1".to_string(),
        }
    }

    fn received() -> Evidence {
        Evidence::Received {
            request_id: "req-1".to_string(),
        }
    }

    /// C09-N: a stored response plus verified completion evidence restores the
    /// completed state with no new execution.
    #[test]
    fn stored_and_verified_result_restores_completion() {
        let ev =
            EvidenceSet::new()
                .with(delivered())
                .with(received())
                .with(Evidence::VerifiedResult {
                    result_ref: "res-7".to_string(),
                    durable: true,
                });
        let j = judge(&attempt(), &ev);
        assert_eq!(
            j.verdict,
            Verdict::AlreadyComplete {
                result_ref: "res-7".to_string()
            }
        );
        assert_eq!(j.extra_workers, 0);
        assert!(!j.may_create_next_attempt);
    }

    /// A result that was seen but never confirmed stored is not a completion:
    /// C01 forbids emitting success before the write is confirmed.
    #[test]
    fn non_durable_result_is_not_completion() {
        let ev = EvidenceSet::new()
            .with(received())
            .with(Evidence::VerifiedResult {
                result_ref: "res-7".to_string(),
                durable: false,
            });
        let j = judge(&attempt(), &ev);
        assert_ne!(
            j.verdict,
            Verdict::AlreadyComplete {
                result_ref: "res-7".to_string()
            }
        );
        assert!(!j.may_create_next_attempt);
    }

    /// C09-B: live worker with progress only — reattach, zero extra workers.
    #[test]
    fn live_worker_with_progress_reattaches_without_new_worker() {
        let ev = EvidenceSet::new()
            .with(received())
            .with(Evidence::LiveWorker {
                progress_only: true,
            });
        let j = judge(&attempt(), &ev);
        assert_eq!(j.verdict, Verdict::Reattach);
        assert_eq!(j.extra_workers, 0);
        assert!(!j.may_create_next_attempt);
    }

    /// C09-X: delivered, no receipt for that id, outcome unknown — say so, and
    /// do not authorise another write.
    #[test]
    fn delivery_without_receipt_is_insufficient() {
        let ev = EvidenceSet::new().with(delivered());
        let j = judge(&attempt(), &ev);
        assert_eq!(
            j.verdict,
            Verdict::EvidenceInsufficient {
                reason: Insufficient::DeliveredWithoutReceipt
            }
        );
        assert_eq!(j.extra_workers, 0);
        assert!(!j.may_create_next_attempt);
    }

    /// A receipt for a *different* request id does not answer for this one.
    #[test]
    fn receipt_of_other_request_is_not_receipt() {
        let ev = EvidenceSet::new()
            .with(delivered())
            .with(Evidence::Received {
                request_id: "req-2".to_string(),
            });
        let j = judge(&attempt(), &ev);
        assert_eq!(
            j.verdict,
            Verdict::EvidenceInsufficient {
                reason: Insufficient::DeliveredWithoutReceipt
            }
        );
    }

    /// A timeout is not evidence of anything: it can never grant a rerun.
    #[test]
    fn timeout_alone_never_grants_rerun() {
        let ev = EvidenceSet::new().with(delivered()).with(Evidence::Timeout);
        let j = judge(&attempt(), &ev);
        assert_eq!(
            j.verdict,
            Verdict::EvidenceInsufficient {
                reason: Insufficient::TimeoutOnly
            }
        );
        assert!(!j.may_create_next_attempt);
    }

    fn checkpoint_at(stage: Stage) -> Evidence {
        Evidence::DurableCheckpoint {
            checkpoint: CheckpointId::new("ckpt-3"),
            stage,
        }
    }

    /// A next attempt is allowed only once the previous writer is confirmed
    /// stopped *and* its output preserved.
    #[test]
    fn resume_granted_only_after_writer_stopped_and_output_preserved() {
        let ev = EvidenceSet::new()
            .with(received())
            .with(checkpoint_at(Stage::StagedResultVerified))
            .with(Evidence::PriorWriterStopped {
                output_preserved: true,
            });
        let j = judge(&attempt(), &ev);
        assert_eq!(
            j.verdict,
            Verdict::ResumeGranted {
                checkpoint: CheckpointId::new("ckpt-3"),
                from_stage: Stage::StagedResultVerified,
            }
        );
        assert!(j.may_create_next_attempt);
        assert_eq!(j.extra_workers, 1);
    }

    #[test]
    fn checkpoint_without_stopped_writer_blocks_resume() {
        let ev = EvidenceSet::new()
            .with(received())
            .with(checkpoint_at(Stage::StagedResultVerified));
        let j = judge(&attempt(), &ev);
        assert_eq!(
            j.verdict,
            Verdict::BlockedResume {
                reason: Blocked::PriorWriterNotStopped
            }
        );
        assert!(!j.may_create_next_attempt);
    }

    #[test]
    fn stopped_writer_with_unpreserved_output_blocks_resume() {
        let ev = EvidenceSet::new()
            .with(received())
            .with(checkpoint_at(Stage::Prepared))
            .with(Evidence::PriorWriterStopped {
                output_preserved: false,
            });
        let j = judge(&attempt(), &ev);
        assert_eq!(
            j.verdict,
            Verdict::BlockedResume {
                reason: Blocked::OutputNotPreserved
            }
        );
        assert!(!j.may_create_next_attempt);
    }

    /// G06: published but persistence unconfirmed — neither success nor
    /// failure is asserted, and no resume is granted.
    #[test]
    fn published_without_persist_confirmation_requires_confirmation() {
        let ev = EvidenceSet::new()
            .with(received())
            .with(checkpoint_at(Stage::Published))
            .with(Evidence::PriorWriterStopped {
                output_preserved: true,
            });
        let j = judge(&attempt(), &ev);
        assert_eq!(
            j.verdict,
            Verdict::PublishConfirmationRequired {
                checkpoint: CheckpointId::new("ckpt-3")
            }
        );
        assert!(!j.may_create_next_attempt);
        assert_eq!(j.extra_workers, 0);
    }

    /// Cancellation outranks automatic resume, and published data is reported
    /// rather than rolled back (G06-R).
    #[test]
    fn cancellation_outranks_resumable_checkpoint() {
        let ev = EvidenceSet::new()
            .with(received())
            .with(checkpoint_at(Stage::Published))
            .with(Evidence::PriorWriterStopped {
                output_preserved: true,
            })
            .with(Evidence::Cancelled);
        let j = judge(&attempt(), &ev);
        assert_eq!(
            j.verdict,
            Verdict::CancelledNoResume {
                published_preserved: true
            }
        );
        assert!(!j.may_create_next_attempt);
        assert_eq!(j.extra_workers, 0);
    }

    /// An already-stored completion is a fact; a later cancellation does not
    /// rewrite terminal history (C01 "종료 이력은 수정하지 않는다").
    #[test]
    fn durable_completion_survives_later_cancellation() {
        let ev = EvidenceSet::new()
            .with(received())
            .with(Evidence::VerifiedResult {
                result_ref: "res-7".to_string(),
                durable: true,
            })
            .with(Evidence::Cancelled);
        let j = judge(&attempt(), &ev);
        assert_eq!(
            j.verdict,
            Verdict::AlreadyComplete {
                result_ref: "res-7".to_string()
            }
        );
    }

    /// An explicit operator retry grants what a timeout never could — but only
    /// when it names this attempt.
    #[test]
    fn explicit_retry_grants_only_for_named_attempt() {
        let base = EvidenceSet::new().with(delivered()).with(Evidence::Timeout);
        let mine = base
            .clone()
            .with(Evidence::ExplicitRetryAuthorized { attempt: attempt() });
        let other = base.with(Evidence::ExplicitRetryAuthorized {
            attempt: AttemptId::new("attempt-other"),
        });
        assert!(judge(&attempt(), &mine).may_create_next_attempt);
        assert!(!judge(&attempt(), &other).may_create_next_attempt);
    }

    /// Re-collecting the same facts must not change the verdict.
    #[test]
    fn duplicate_evidence_is_idempotent() {
        let once = EvidenceSet::new()
            .with(received())
            .with(Evidence::LiveWorker {
                progress_only: true,
            });
        let twice = once.clone().with(received()).with(Evidence::LiveWorker {
            progress_only: true,
        });
        assert_eq!(
            judge(&attempt(), &once).verdict,
            judge(&attempt(), &twice).verdict
        );
    }

    #[test]
    fn empty_evidence_is_insufficient() {
        let j = judge(&attempt(), &EvidenceSet::new());
        assert_eq!(
            j.verdict,
            Verdict::EvidenceInsufficient {
                reason: Insufficient::NoEvidence
            }
        );
        assert!(!j.may_create_next_attempt);
    }

    // -- C09-R: concurrency ------------------------------------------------

    fn resumable() -> EvidenceSet {
        EvidenceSet::new()
            .with(received())
            .with(checkpoint_at(Stage::StagedResultVerified))
            .with(Evidence::PriorWriterStopped {
                output_preserved: true,
            })
    }

    /// Two coordinators reconcile the same interruption point: both may read
    /// the same conclusion, exactly one may own the next attempt.
    #[test]
    fn two_coordinators_one_owner_of_next_attempt() {
        let mut reg = Registry::new();
        let a = CoordinatorId::new("coord-a");
        let b = CoordinatorId::new("coord-b");
        let ev = resumable();

        let first = reconcile(&mut reg, &a, &attempt(), &ev);
        let second = reconcile(&mut reg, &b, &attempt(), &ev);

        assert_eq!(first.claim, Claim::Granted);
        assert_eq!(second.claim, Claim::Held { holder: a.clone() });
        assert!(first.judgement.may_create_next_attempt);
        assert!(!second.judgement.may_create_next_attempt);
        assert_eq!(
            first.judgement.extra_workers + second.judgement.extra_workers,
            1
        );
        // Same evidence, same conclusion for both — only authority differs.
        assert_eq!(first.judgement.verdict, second.judgement.verdict);
    }

    /// On user cancellation neither coordinator starts anything.
    #[test]
    fn on_cancellation_neither_coordinator_starts_work() {
        let mut reg = Registry::new();
        let ev = resumable().with(Evidence::Cancelled);
        let a = reconcile(&mut reg, &CoordinatorId::new("coord-a"), &attempt(), &ev);
        let b = reconcile(&mut reg, &CoordinatorId::new("coord-b"), &attempt(), &ev);
        for r in [&a, &b] {
            assert_eq!(
                r.judgement.verdict,
                Verdict::CancelledNoResume {
                    published_preserved: false
                }
            );
            assert!(!r.judgement.may_create_next_attempt);
            assert_eq!(r.judgement.extra_workers, 0);
        }
    }

    /// The holder re-entering is not a second coordinator.
    #[test]
    fn holder_reclaim_is_idempotent() {
        let mut reg = Registry::new();
        let a = CoordinatorId::new("coord-a");
        let ev = resumable();
        assert_eq!(
            reconcile(&mut reg, &a, &attempt(), &ev).claim,
            Claim::Granted
        );
        let again = reconcile(&mut reg, &a, &attempt(), &ev);
        assert_eq!(again.claim, Claim::Granted);
        assert!(again.judgement.may_create_next_attempt);
    }

    /// Distinct checkpoints of one attempt are distinct points; distinct
    /// attempts never contend.
    #[test]
    fn claims_are_scoped_to_attempt_and_checkpoint() {
        let mut reg = Registry::new();
        let a = CoordinatorId::new("coord-a");
        let b = CoordinatorId::new("coord-b");
        let k1 = ClaimKey::new(attempt(), Some(CheckpointId::new("ckpt-3")));
        let k2 = ClaimKey::new(attempt(), Some(CheckpointId::new("ckpt-4")));
        let k3 = ClaimKey::new(AttemptId::new("attempt-β-02"), None);
        assert_eq!(reg.claim(k1.clone(), &a), Claim::Granted);
        assert_eq!(reg.claim(k2, &b), Claim::Granted);
        assert_eq!(reg.claim(k3, &b), Claim::Granted);
        assert_eq!(reg.claim(k1.clone(), &b), Claim::Held { holder: a.clone() });
        assert_eq!(reg.holder(&k1), Some(&a));
    }

    /// Only the holder may release, and a release reopens the point.
    #[test]
    fn only_holder_releases() {
        let mut reg = Registry::new();
        let a = CoordinatorId::new("coord-a");
        let b = CoordinatorId::new("coord-b");
        let k = ClaimKey::new(attempt(), None);
        assert_eq!(reg.claim(k.clone(), &a), Claim::Granted);
        assert!(!reg.release(&k, &b));
        assert_eq!(reg.holder(&k), Some(&a));
        assert!(reg.release(&k, &a));
        assert_eq!(reg.claim(k, &b), Claim::Granted);
    }

    /// Exclusivity must hold when the claims actually race on threads, not
    /// only in call order: one grant, every other caller told who holds it.
    #[test]
    fn concurrent_claims_yield_exactly_one_owner() {
        use std::sync::{Arc, Barrier, Mutex};

        let reg = Arc::new(Mutex::new(Registry::new()));
        let gate = Arc::new(Barrier::new(8));
        let ev = Arc::new(resumable());

        let workers: Vec<_> = (0..8)
            .map(|i| {
                let reg = Arc::clone(&reg);
                let gate = Arc::clone(&gate);
                let ev = Arc::clone(&ev);
                std::thread::spawn(move || {
                    let me = CoordinatorId::new(&format!("coord-{i}"));
                    gate.wait();
                    let out = {
                        let mut guard = reg.lock().expect("registry mutex");
                        reconcile(&mut guard, &me, &attempt(), &ev)
                    };
                    (
                        out.judgement.may_create_next_attempt,
                        out.judgement.extra_workers,
                    )
                })
            })
            .collect();

        let results: Vec<(bool, usize)> = workers
            .into_iter()
            .map(|h| h.join().expect("worker thread"))
            .collect();

        assert_eq!(results.iter().filter(|(may, _)| *may).count(), 1);
        assert_eq!(results.iter().map(|(_, n)| *n).sum::<usize>(), 1);
    }

    // -- MUST-4(a): contradictory preservation evidence fails closed --------

    fn stopped(output_preserved: bool) -> Evidence {
        Evidence::PriorWriterStopped { output_preserved }
    }

    /// Contradictory evidence about whether the output survived must never
    /// authorise a next attempt, **in either collection order**. Taking the
    /// first match made the verdict depend on order and failed open.
    #[test]
    fn contradictory_preservation_blocks_in_both_orders() {
        for grounds in [
            [stopped(true), stopped(false)],
            [stopped(false), stopped(true)],
        ] {
            let ev = EvidenceSet::new()
                .with(received())
                .with(checkpoint_at(Stage::StagedResultVerified))
                .with(grounds[0].clone())
                .with(grounds[1].clone());
            let j = judge(&attempt(), &ev);
            assert_eq!(
                j.verdict,
                Verdict::BlockedResume {
                    reason: Blocked::OutputNotPreserved
                },
                "order {grounds:?} must fail closed"
            );
            assert!(!j.may_create_next_attempt);
            assert_eq!(j.extra_workers, 0);
        }
    }

    /// A single `false` among several `true`s still blocks — one credible
    /// report that the output did not survive is enough to refuse.
    #[test]
    fn any_unpreserved_report_blocks_resume() {
        let ev = EvidenceSet::new()
            .with(checkpoint_at(Stage::Prepared))
            .with(stopped(true))
            .with(stopped(true))
            .with(stopped(false));
        assert_eq!(
            judge(&attempt(), &ev).verdict,
            Verdict::BlockedResume {
                reason: Blocked::OutputNotPreserved
            }
        );
    }

    /// Re-collecting the *same* preservation fact is still idempotent: a
    /// duplicate must not be mistaken for a contradiction.
    #[test]
    fn duplicate_preservation_evidence_still_grants() {
        let ev = EvidenceSet::new()
            .with(checkpoint_at(Stage::StagedResultVerified))
            .with(stopped(true))
            .with(stopped(true));
        let j = judge(&attempt(), &ev);
        assert_eq!(
            j.verdict,
            Verdict::ResumeGranted {
                checkpoint: CheckpointId::new("ckpt-3"),
                from_stage: Stage::StagedResultVerified,
            }
        );
        assert!(j.may_create_next_attempt);
    }

    // -- MUST-4(b): tied checkpoint identities ------------------------------

    fn ckpt(id: &str, stage: Stage) -> Evidence {
        Evidence::DurableCheckpoint {
            checkpoint: CheckpointId::new(id),
            stage,
        }
    }

    /// Two distinct identities at the equally advanced stage cannot authorise a
    /// resume: naming one of them would invent authority over which target the
    /// next attempt writes. Refused explicitly, and identically in both orders.
    #[test]
    fn conflicting_checkpoint_identities_are_refused_in_both_orders() {
        let a = ckpt("ckpt-a", Stage::StagedResultVerified);
        let b = ckpt("ckpt-b", Stage::StagedResultVerified);
        let expected = Verdict::ConflictingCheckpointIdentities {
            stage: Stage::StagedResultVerified,
            ids: vec![CheckpointId::new("ckpt-a"), CheckpointId::new("ckpt-b")],
        };
        for grounds in [[&a, &b], [&b, &a]] {
            let ev = EvidenceSet::new()
                .with(received())
                .with(grounds[0].clone())
                .with(grounds[1].clone())
                .with(stopped(true));
            let j = judge(&attempt(), &ev);
            assert_eq!(j.verdict, expected, "order {grounds:?} must refuse alike");
            assert!(!j.may_create_next_attempt);
            assert_eq!(j.extra_workers, 0);
        }
    }

    /// A lower-staged rival is not a conflict: the most advanced persisted
    /// stage still wins, whatever order the grounds arrived in.
    #[test]
    fn a_less_advanced_checkpoint_is_not_a_conflict() {
        let high = ckpt("ckpt-high", Stage::StagedResultVerified);
        let low = ckpt("ckpt-low", Stage::Prepared);
        for grounds in [[&high, &low], [&low, &high]] {
            let ev = EvidenceSet::new()
                .with(grounds[0].clone())
                .with(grounds[1].clone())
                .with(stopped(true));
            assert_eq!(
                judge(&attempt(), &ev).verdict,
                Verdict::ResumeGranted {
                    checkpoint: CheckpointId::new("ckpt-high"),
                    from_stage: Stage::StagedResultVerified,
                }
            );
        }
    }

    /// The same checkpoint reported twice is one checkpoint.
    #[test]
    fn duplicate_checkpoint_identity_is_not_a_conflict() {
        let ev = EvidenceSet::new()
            .with(ckpt("ckpt-3", Stage::Prepared))
            .with(ckpt("ckpt-3", Stage::Prepared))
            .with(stopped(true));
        assert_eq!(
            judge(&attempt(), &ev).verdict,
            Verdict::ResumeGranted {
                checkpoint: CheckpointId::new("ckpt-3"),
                from_stage: Stage::Prepared,
            }
        );
    }

    /// C09-R under reordering: two coordinators holding the *same* facts in
    /// different order must claim the same point, so exactly one is granted.
    /// An order-dependent claim key let both win.
    #[test]
    fn reversed_grounds_do_not_create_two_owners() {
        let a = ckpt("ckpt-a", Stage::StagedResultVerified);
        let b = ckpt("ckpt-b", Stage::StagedResultVerified);
        let forward = EvidenceSet::new()
            .with(a.clone())
            .with(b.clone())
            .with(stopped(true));
        let reversed = EvidenceSet::new().with(b).with(a).with(stopped(true));

        let mut reg = Registry::new();
        let first = reconcile(
            &mut reg,
            &CoordinatorId::new("coord-a"),
            &attempt(),
            &forward,
        );
        let second = reconcile(
            &mut reg,
            &CoordinatorId::new("coord-b"),
            &attempt(),
            &reversed,
        );

        assert_eq!(first.claim, Claim::Granted);
        assert_eq!(
            second.claim,
            Claim::Held {
                holder: CoordinatorId::new("coord-a")
            }
        );
        assert_eq!(
            [&first, &second]
                .iter()
                .filter(|r| r.judgement.may_create_next_attempt)
                .count(),
            0,
            "a conflicted identity set authorises no next attempt at all"
        );
    }

    /// Two *different* conflicts must not share a claim. Ids that concatenate
    /// alike (`ab`+`c` vs `a`+`bc`) would collide under any plain join, which
    /// would let one conflict's coordinator lock another's point.
    #[test]
    fn unrelated_conflicts_claim_different_points() {
        let set = |x: &str, y: &str| {
            EvidenceSet::new()
                .with(ckpt(x, Stage::Prepared))
                .with(ckpt(y, Stage::Prepared))
        };
        let mut reg = Registry::new();
        let a = CoordinatorId::new("coord-a");
        let b = CoordinatorId::new("coord-b");
        assert_eq!(
            reconcile(&mut reg, &a, &attempt(), &set("ab", "c")).claim,
            Claim::Granted
        );
        assert_eq!(
            reconcile(&mut reg, &b, &attempt(), &set("a", "bc")).claim,
            Claim::Granted,
            "a different conflict set is a different interruption point"
        );
    }

    /// Order must not change the claimed point for an unambiguous set either.
    #[test]
    fn claim_key_is_independent_of_ground_order() {
        let high = ckpt("ckpt-high", Stage::StagedResultVerified);
        let low = ckpt("ckpt-low", Stage::Prepared);
        let forward = EvidenceSet::new().with(high.clone()).with(low.clone());
        let reversed = EvidenceSet::new().with(low).with(high);

        let mut reg = Registry::new();
        let a = CoordinatorId::new("coord-a");
        assert_eq!(
            reconcile(&mut reg, &a, &attempt(), &forward).claim,
            Claim::Granted
        );
        assert_eq!(
            reconcile(
                &mut reg,
                &CoordinatorId::new("coord-b"),
                &attempt(),
                &reversed
            )
            .claim,
            Claim::Held { holder: a }
        );
    }
}
