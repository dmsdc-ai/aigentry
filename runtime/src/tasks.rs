//! tasks.rs — pure in-memory Tasks domain (C01 lifecycle, C03 plan readiness).
//!
//! Pure domain only: a transition function separated from storage (C01 TDD),
//! and a readiness computation over the plan graph (C03 TDD). Covers result
//! evidence (C01-N), completion-event idempotency (C01-B), rejection with the
//! revision preserved (C01-X), single-transition-per-revision (C01 경계),
//! verified-result gating (C03-N), cycle reporting (C03-X) and absent
//! prerequisite reporting (C03 상태와 복구). No `unsafe`, no dependencies,
//! no I/O.
//!
//! C01 bugfix scope (task 1384). Five refusals the transition function was
//! missing, all in-memory and none of them a wire or storage change:
//!   1. a `Complete` naming an attempt other than the one `Start` put in
//!      flight (`AttemptMismatch`);
//!   2. a blank id or result reference (`BlankField`);
//!   3. a confirmed event id resent with a different body (`EventConflict`),
//!      which C01-B previously answered as a silent duplicate;
//!   4. a revision already at `u64::MAX` (`RevisionOverflow`), previously an
//!      arithmetic overflow panic;
//!   5. `apply_at` answering an *exact* replay from the ledger instead of
//!      rejecting it as stale.
//!
//! Attempt matching needs a `Start` to have been observed, so a `Task` built
//! directly at `Running` (no attempt recorded) keeps its prior behaviour.
//!
//! Out of scope: duplicate plan ids in `ready_set` — reporting them needs a
//! `Readiness` variant this task must not add; see the pinning test.

use std::collections::{BTreeMap, BTreeSet};

#[cfg(test)]
#[path = "tasks_tests.rs"]
mod tests;

// ---------------------------------------------------------------------------
// C01 — state spaces
// ---------------------------------------------------------------------------

/// Internal execution state (C01). Proposed names; distinct from `WorkStatus`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ExecState {
    Created,
    Ready,
    WaitingApproval,
    Running,
    Completed,
    Failed,
    Cancelled,
    Suspended,
    OutcomeUnknown,
}

impl ExecState {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            ExecState::Completed | ExecState::Failed | ExecState::Cancelled
        )
    }
}

/// The WORK board value (S4 HTTP-04: todo/doing/review/done). A SEPARATE state
/// space: C01 forbids writing execution state over it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkStatus {
    Todo,
    Doing,
    Review,
    Done,
}

/// One verified result reference. C01-N: exactly one after a verified completion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvidenceRef {
    pub attempt_id: String,
    pub result_ref: String,
}

#[derive(Debug, Clone)]
pub struct Task {
    /// Exact bytes preserved (C01: "ID의 정확한 바이트를 보존한다").
    pub id: String,
    pub revision: u64,
    pub state: ExecState,
    pub work: WorkStatus,
    pub deps: Vec<String>,
    /// Verified result references. C01-N requires exactly one after completion.
    pub evidence: Vec<EvidenceRef>,
    /// Confirmed event id -> event body, for C01-B replay detection. The body
    /// is kept structurally so that a reused id with a different body is a
    /// conflict rather than a silent duplicate.
    pub confirmed_events: BTreeMap<String, Event>,
    /// The attempt a `Start` put into flight, when one was observed. `None` for
    /// a task observed mid-flight (no `Start` seen), which cannot match.
    pub attempt_id: Option<String>,
}

impl Task {
    pub fn new(id: &str) -> Self {
        Task {
            id: id.to_string(),
            revision: 0,
            state: ExecState::Created,
            work: WorkStatus::Todo,
            deps: Vec::new(),
            evidence: Vec::new(),
            confirmed_events: BTreeMap::new(),
            attempt_id: None,
        }
    }

    pub fn at(mut self, state: ExecState, revision: u64) -> Self {
        self.state = state;
        self.revision = revision;
        self
    }

    pub fn with_work(mut self, work: WorkStatus) -> Self {
        self.work = work;
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    Plan,
    RequireApproval,
    Approve,
    Start {
        attempt_id: String,
    },
    Complete {
        event_id: String,
        attempt_id: String,
        result_ref: String,
    },
    Fail {
        event_id: String,
    },
    Cancel,
    Suspend,
    /// Suspended -> Ready after re-verification.
    Verify,
}

impl Event {
    /// The state this event is asking for; used in the rejection reason.
    pub fn intent(&self) -> ExecState {
        match self {
            Event::Plan | Event::Approve | Event::Verify => ExecState::Ready,
            Event::RequireApproval => ExecState::WaitingApproval,
            Event::Start { .. } => ExecState::Running,
            Event::Complete { .. } => ExecState::Completed,
            Event::Fail { .. } => ExecState::Failed,
            Event::Cancel => ExecState::Cancelled,
            Event::Suspend => ExecState::Suspended,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Rejection {
    /// The stored revision is not the one the caller transitioned from.
    StaleRevision { stored: u64, offered: u64 },
    /// No transition exists from `from` to `to`.
    IllegalTransition { from: ExecState, to: ExecState },
    /// A required id or result reference was blank; exact bytes cannot be
    /// preserved for a value that is not there.
    BlankField { field: &'static str },
    /// The event names an attempt other than the one `Start` put in flight.
    AttemptMismatch { running: String, offered: String },
    /// A confirmed event id was resent with a different body (C01-B is
    /// idempotency, not overwrite).
    EventConflict { event_id: String },
    /// The revision counter cannot advance past `u64::MAX`.
    RevisionOverflow { stored: u64 },
}

/// Result of a transition attempt.
#[derive(Debug, Clone)]
pub struct Applied {
    pub task: Task,
    /// Whether the stored state actually moved.
    pub transitioned: bool,
    /// C01-B: this event had already been confirmed; the stored result is returned.
    pub duplicate: bool,
}

/// The confirmable event id carried by an event, if any (C01-B replay ledger).
fn confirmable_event_id(event: &Event) -> Option<&str> {
    match event {
        Event::Complete { event_id, .. } | Event::Fail { event_id } => Some(event_id.as_str()),
        _ => None,
    }
}

/// Body of a confirmable event, as the ledger keeps it. Two deliveries are the
/// *same* delivery only when their bodies are equal — compared field by field
/// on the `Event` itself, never on a joined string: any separator byte chosen
/// for a join can also occur inside a field, which would make two different
/// bodies one key. The event id is cleared so the comparison is of the body
/// alone, and the field bytes are kept exactly as received (no trim).
fn body_fingerprint(event: &Event) -> Event {
    match event {
        Event::Complete {
            attempt_id,
            result_ref,
            ..
        } => Event::Complete {
            event_id: String::new(),
            attempt_id: attempt_id.clone(),
            result_ref: result_ref.clone(),
        },
        Event::Fail { .. } => Event::Fail {
            event_id: String::new(),
        },
        other => other.clone(),
    }
}

/// C01 입력: every id and result reference carries exact bytes, so a blank one
/// is refused before it can reach the ledger or the evidence list.
fn check_fields(event: &Event) -> Result<(), Rejection> {
    let blank = |field: &'static str, value: &str| {
        if value.is_empty() {
            Err(Rejection::BlankField { field })
        } else {
            Ok(())
        }
    };
    match event {
        Event::Start { attempt_id } => blank("attempt_id", attempt_id),
        Event::Complete {
            event_id,
            attempt_id,
            result_ref,
        } => {
            blank("event_id", event_id)?;
            blank("attempt_id", attempt_id)?;
            blank("result_ref", result_ref)
        }
        Event::Fail { event_id } => blank("event_id", event_id),
        _ => Ok(()),
    }
}

/// C01-B ledger lookup: `Some(Ok(()))` for an exact replay, `Some(Err(..))` for
/// a reused id with a different body, `None` when the id is new.
fn replay_verdict(task: &Task, event: &Event) -> Option<Result<(), Rejection>> {
    let event_id = confirmable_event_id(event)?;
    let confirmed = task.confirmed_events.get(event_id)?;
    if *confirmed == body_fingerprint(event) {
        Some(Ok(()))
    } else {
        Some(Err(Rejection::EventConflict {
            event_id: event_id.to_string(),
        }))
    }
}

/// Pure transition function. Storage is deliberately not modelled (C01 TDD:
/// "순수 전이 함수와 저장을 분리").
///
/// Legal pairs move the state and bump the revision; every other pair is
/// rejected with the revision preserved (C01-X). A completion/failure event
/// that was already confirmed is answered from the replay ledger without a
/// further transition (C01-B), and a verified completion records exactly one
/// result reference (C01-N).
pub fn apply(task: &Task, event: &Event) -> Result<Applied, Rejection> {
    check_fields(event)?;

    // C01-B: 같은 완료 이벤트 재전송은 추가 전이 없이 이미 확인된 결과를 반환한다.
    // 같은 id의 다른 내용은 거부한다.
    if let Some(verdict) = replay_verdict(task, event) {
        verdict?;
        return Ok(Applied {
            task: task.clone(),
            transitioned: false,
            duplicate: true,
        });
    }

    let next = match (task.state, event) {
        (ExecState::Created, Event::Plan) => ExecState::Ready,
        (ExecState::Ready, Event::RequireApproval) => ExecState::WaitingApproval,
        (ExecState::WaitingApproval, Event::Approve) => ExecState::Ready,
        (ExecState::Ready, Event::Start { .. }) => ExecState::Running,
        (ExecState::Running, Event::Complete { .. }) => ExecState::Completed,
        (ExecState::Running, Event::Fail { .. }) => ExecState::Failed,
        (ExecState::Running, Event::Cancel) => ExecState::Cancelled,
        (ExecState::Running, Event::Suspend) => ExecState::Suspended,
        (ExecState::Suspended, Event::Verify) => ExecState::Ready,
        (from, ev) => {
            return Err(Rejection::IllegalTransition {
                from,
                to: ev.intent(),
            });
        }
    };

    // C01-X: 종료 이벤트는 Start가 띄운 바로 그 시도의 것이어야 한다. Start를
    // 관측하지 못한 작업(`None`)은 대조할 근거가 없으므로 기존 동작을 유지한다.
    if let (Event::Complete { attempt_id, .. }, Some(running)) = (event, task.attempt_id.as_ref()) {
        if attempt_id != running {
            return Err(Rejection::AttemptMismatch {
                running: running.clone(),
                offered: attempt_id.clone(),
            });
        }
    }

    let Some(next_revision) = task.revision.checked_add(1) else {
        return Err(Rejection::RevisionOverflow {
            stored: task.revision,
        });
    };

    let mut moved = task.clone();
    moved.state = next;
    moved.revision = next_revision;
    // The WORK board value is a separate state space and is never written here.

    if let Event::Start { attempt_id } = event {
        moved.attempt_id = Some(attempt_id.clone());
    }
    if let Some(event_id) = confirmable_event_id(event) {
        moved
            .confirmed_events
            .insert(event_id.to_string(), body_fingerprint(event));
    }
    // C01-N: a verified completion leaves exactly one result reference.
    if let Event::Complete {
        attempt_id,
        result_ref,
        ..
    } = event
    {
        let evidence = EvidenceRef {
            attempt_id: attempt_id.clone(),
            result_ref: result_ref.clone(),
        };
        if !moved.evidence.contains(&evidence) {
            moved.evidence.push(evidence);
        }
    }

    Ok(Applied {
        task: moved,
        transitioned: true,
        duplicate: false,
    })
}

/// Apply with an expected revision (C01: "동일 revision의 다음 전이는 하나다").
///
/// A confirmed event replayed with the revision it was confirmed at is the same
/// delivery arriving twice, not a second transition from a spent revision, so
/// the ledger answers it (C01-B) before the staleness guard runs. Only an exact
/// replay is let through: a reused id with a different body is still a conflict
/// and any other event at a spent revision is still stale.
pub fn apply_at(task: &Task, offered_revision: u64, event: &Event) -> Result<Applied, Rejection> {
    check_fields(event)?;
    if let Some(verdict) = replay_verdict(task, event) {
        verdict?;
        // The ledger answers a replay only at a revision the store has
        // actually reached. A revision beyond the stored one was never
        // observed here, so it is a caller out of step, not a redelivery.
        if offered_revision <= task.revision {
            return Ok(Applied {
                task: task.clone(),
                transitioned: false,
                duplicate: true,
            });
        }
    }
    if offered_revision != task.revision {
        return Err(Rejection::StaleRevision {
            stored: task.revision,
            offered: offered_revision,
        });
    }
    apply(task, event)
}

// ---------------------------------------------------------------------------
// C03 — plan readiness
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct PlanTask {
    pub id: String,
    pub deps: Vec<String>,
    pub state: ExecState,
    /// Whether this task's result has passed C01 result verification.
    pub result_verified: bool,
}

impl PlanTask {
    pub fn new(id: &str, deps: &[&str], state: ExecState) -> Self {
        PlanTask {
            id: id.to_string(),
            deps: deps.iter().map(|d| d.to_string()).collect(),
            state,
            result_verified: false,
        }
    }

    pub fn verified(mut self) -> Self {
        self.result_verified = true;
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Readiness {
    /// Deterministic, sorted ids of independent unblocked tasks.
    Ready(Vec<String>),
    /// C03-X: the plan contains a cycle; the returned path names it.
    Cycle(Vec<String>),
    /// C03: prerequisites that are not in the plan at all.
    MissingPrerequisites(Vec<String>),
}

/// C03: prerequisites named by the plan but absent from it, sorted and deduped.
fn missing_prerequisites(plan: &[PlanTask]) -> Vec<String> {
    let known: BTreeSet<&str> = plan.iter().map(|t| t.id.as_str()).collect();
    let missing: BTreeSet<&str> = plan
        .iter()
        .flat_map(|t| t.deps.iter())
        .map(|d| d.as_str())
        .filter(|d| !known.contains(d))
        .collect();
    missing.into_iter().map(|d| d.to_string()).collect()
}

/// C03-X: the first dependency cycle reachable in the plan, as a path of ids.
/// Iterative DFS over `id -> deps`; deterministic because the roots are walked
/// in the plan's own order and each node's deps in their declared order.
fn find_cycle(plan: &[PlanTask]) -> Option<Vec<String>> {
    #[derive(Clone, Copy, PartialEq)]
    enum Mark {
        Unseen,
        OnPath,
        Done,
    }

    let ids: Vec<&str> = plan.iter().map(|t| t.id.as_str()).collect();
    let deps_of = |id: &str| -> &[String] {
        plan.iter()
            .find(|t| t.id == id)
            .map(|t| t.deps.as_slice())
            .unwrap_or(&[])
    };
    let index_of = |id: &str| ids.iter().position(|k| *k == id);

    let mut mark = vec![Mark::Unseen; plan.len()];

    for root in 0..plan.len() {
        if mark[root] != Mark::Unseen {
            continue;
        }
        // (node index, next dependency to visit)
        let mut stack: Vec<(usize, usize)> = vec![(root, 0)];
        mark[root] = Mark::OnPath;

        while let Some(&mut (node, ref mut cursor)) = stack.last_mut() {
            let deps = deps_of(ids[node]);
            if *cursor >= deps.len() {
                mark[node] = Mark::Done;
                stack.pop();
                continue;
            }
            let dep = deps[*cursor].as_str();
            *cursor += 1;
            let Some(next) = index_of(dep) else {
                continue; // absent prerequisites are reported separately
            };
            match mark[next] {
                Mark::OnPath => {
                    let start = stack.iter().position(|(n, _)| *n == next).unwrap_or(0);
                    let mut path: Vec<String> = stack[start..]
                        .iter()
                        .map(|(n, _)| ids[*n].to_string())
                        .collect();
                    path.push(ids[next].to_string());
                    return Some(path);
                }
                Mark::Done => continue,
                Mark::Unseen => {
                    mark[next] = Mark::OnPath;
                    stack.push((next, 0));
                }
            }
        }
    }
    None
}

/// Deterministic ready list (C03).
///
/// Absent prerequisites and cycles are reported before any candidate is
/// offered, because C03 requires both to be flagged "배정 전에". Otherwise a
/// candidate is ready when it has not started yet and every dependency is
/// `Completed` *and* its result has passed verification (C03-N).
pub fn ready_set(plan: &[PlanTask]) -> Readiness {
    let missing = missing_prerequisites(plan);
    if !missing.is_empty() {
        return Readiness::MissingPrerequisites(missing);
    }
    if let Some(path) = find_cycle(plan) {
        return Readiness::Cycle(path);
    }

    let mut ready: Vec<String> = Vec::new();
    for task in plan {
        if task.state != ExecState::Created && task.state != ExecState::Ready {
            continue;
        }
        let unblocked = task.deps.iter().all(|dep| {
            plan.iter()
                .find(|t| &t.id == dep)
                .map(|t| t.state == ExecState::Completed && t.result_verified)
                .unwrap_or(false)
        });
        if unblocked {
            ready.push(task.id.clone());
        }
    }

    ready.sort();
    Readiness::Ready(ready)
}

// ---------------------------------------------------------------------------
// C03 — JSON operator surface for the runtime op table
// ---------------------------------------------------------------------------

use serde_json::{json, Map, Value};

/// Operator entry point. Only op `"ready"` is served here.
///
/// Payload: `{"tasks":[{"id":"a","deps":[],"completed":false,"verified":false}]}`
///
/// `id` is required and its exact bytes are preserved; `deps` defaults to an
/// empty list. A task is unstarted unless `completed` says otherwise, and a
/// completion only releases its dependants once `verified` is also true
/// (C03-N) — the plan never invents a verification it was not given.
///
/// The answer is one of
/// `{"kind":"ready","ready":[…]}`,
/// `{"kind":"cycle","cycle":[…]}` (C03-X) or
/// `{"kind":"missing_prerequisites","missingPrerequisites":[…]}`.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "ready" => ready(payload),
        _ => Err("unsupported_op"),
    }
}

fn ready(payload: &Value) -> Result<Value, &'static str> {
    let plan = plan_from(payload)?;
    Ok(match ready_set(&plan) {
        Readiness::Ready(ids) => json!({"kind": "ready", "ready": ids}),
        Readiness::Cycle(path) => json!({"kind": "cycle", "cycle": path}),
        Readiness::MissingPrerequisites(ids) => {
            json!({"kind": "missing_prerequisites", "missingPrerequisites": ids})
        }
    })
}

/// Read the plan exactly as written. A duplicate id is a malformed plan, not a
/// merge: two entries claiming one id have no single state to compute from.
fn plan_from(payload: &Value) -> Result<Vec<PlanTask>, &'static str> {
    let obj: &Map<String, Value> = payload.as_object().ok_or("payload_must_be_object")?;
    let items = obj
        .get("tasks")
        .and_then(Value::as_array)
        .ok_or("tasks_must_be_array")?;

    let mut plan: Vec<PlanTask> = Vec::with_capacity(items.len());
    for raw in items {
        let entry = raw.as_object().ok_or("task_must_be_object")?;
        let id = entry
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or("task_id_required")?;
        if plan.iter().any(|t| t.id == id) {
            return Err("duplicate_task_id");
        }
        let deps = match entry.get("deps") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(a)) => a
                .iter()
                .map(|d| {
                    d.as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .ok_or("dep_must_be_a_non_empty_string")
                })
                .collect::<Result<Vec<String>, _>>()?,
            Some(_) => return Err("deps_must_be_array"),
        };
        let completed = flag(entry, "completed")?;
        let verified = flag(entry, "verified")?;
        plan.push(PlanTask {
            id: id.to_string(),
            deps,
            state: if completed {
                ExecState::Completed
            } else {
                ExecState::Created
            },
            result_verified: verified,
        });
    }
    Ok(plan)
}

/// An optional boolean signal. A non-boolean is refused rather than read as
/// false, so a malformed signal never silently becomes "not completed".
fn flag(entry: &Map<String, Value>, key: &'static str) -> Result<bool, &'static str> {
    match entry.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(b)) => Ok(*b),
        Some(_) => Err(match key {
            "completed" => "invalid_completed",
            _ => "invalid_verified",
        }),
    }
}
