//! C04 / H06 — the JSON boundary of [`crate::ownership`].
//!
//! The kernel schedules; this module only reads a payload and renders the
//! answer, in the convention [`crate::precheck`] and [`crate::gates`] use: one
//! `dispatch(op, payload)`, ops it does not own refused without running
//! anything, and an error vocabulary of its own namespaced with the op name.
//!
//! One call is one question: a fresh [`crate::ownership::Scheduler`] is built
//! from the stated capacities, aliases and capabilities, asked about the
//! stated ready set, and dropped. Nothing is kept between calls, so no answer
//! depends on a previous one.
//!
//! The rules this boundary keeps, each because the alternative reads as fine:
//!
//! * **A missing capacity is not a free model.** A model absent from
//!   `capacities` is the kernel's own `unsupported_model` deferral; there is
//!   no built-in parallelism number here or in the kernel.
//! * **A missing capability is not a capable writer.** The kernel treats
//!   *silence* about an actor as "keeps holding" on purpose — that is about
//!   live reservations, and it is the controller's duty to describe one — so
//!   a ready row whose writer or reviewer this payload does not describe is
//!   refused here by name rather than scheduled. Silence never crosses as
//!   permission.
//! * **A missing isolation proof is not isolation.** Absent is the kernel's
//!   `Unverified`, which defers; `worktree_only` defers too, and says why.
//! * **A malformed fact is a named refusal.** A capacity that is not a
//!   non-negative integer, a role that is not one of the stated words, a
//!   blank actor id: each is its own error and nothing is scheduled.
//! * **No caller string is echoed.** Tasks come back as their index in the
//!   stated `ready` list, and every resource key as an opaque tag — the
//!   sha-256 of its canonical rendering — so a caller can match a key it
//!   already holds without a path or a service name crossing the wire.

#![forbid(unsafe_code)]

use std::collections::BTreeSet;

use serde_json::{json, Map, Value};

use crate::ownership::{
    ActorCapability, ActorId, AliasFault, Attempt, Capacity, DeferReason, IsolationProof, ModelId,
    Normalizer, PathPlatform, ReservationRequest, ResourceKey, Role, ScheduleOutcome, Scheduler,
};

/// The single entry point. Only `"schedule-decide"` is owned here.
///
/// # Errors
/// Returns this module's own error names: an unsupported op, a payload that is
/// not an object, a fact that was stated malformed, or a writer or reviewer
/// whose capability the payload does not state.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "schedule-decide" => schedule_decide(payload),
        _ => Err("schedule-decide/unsupported-op"),
    }
}

fn schedule_decide(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("schedule-decide/payload-must-be-object")?;
    let normalizer =
        read_aliases(obj.get("aliases"))?.with_platform(read_platform(obj.get("platform"))?);
    let normalizer = read_case_sensitive_roots(obj.get("case_sensitive_roots"), normalizer)?;
    let capacity = read_capacities(obj.get("capacities"))?;
    let capabilities = read_capabilities(obj.get("capabilities"))?;
    let described: BTreeSet<String> = capabilities.iter().map(|c| c.actor.0.clone()).collect();
    let ready = read_ready(obj.get("ready"), &described, &normalizer)?;

    let mut scheduler = Scheduler::new(normalizer, capacity);
    for capability in capabilities {
        scheduler
            .authorize(capability)
            .map_err(|_| "schedule-decide/invalid-capability")?;
    }
    let outcome = scheduler.schedule(&ready);
    Ok(render(&outcome, &ready))
}

// ------------------------------------------------------------------ reading

/// A required non-blank string. Identifies a fact for the kernel and is never
/// rendered back.
fn text(value: Option<&Value>, error: &'static str) -> Result<String, &'static str> {
    let text = value.and_then(Value::as_str).ok_or(error)?;
    if text.trim().is_empty() {
        return Err(error);
    }
    Ok(text.to_string())
}

/// A required boolean. `"true"` is not `true` and `1` is not `true`.
fn flag(value: Option<&Value>, error: &'static str) -> Result<bool, &'static str> {
    match value {
        Some(Value::Bool(flag)) => Ok(*flag),
        Some(_) | None => Err(error),
    }
}

/// The platform whose separators the stated paths are spelled with.
///
/// Absent, null or an unknown name is `NotObserved`, which folds **both**
/// separators: the controller's rule for this kernel is that two writers never
/// reach one file on any platform, and an unstated platform must not be read as
/// "POSIX, surely". The over-refusal that follows is named in the answer.
fn read_platform(value: Option<&Value>) -> Result<PathPlatform, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(PathPlatform::NotObserved),
        Some(Value::String(word)) => match word.as_str() {
            "not_observed" => Ok(PathPlatform::NotObserved),
            "unix" | "macos" | "linux" => Ok(PathPlatform::Unix),
            "windows" => Ok(PathPlatform::Windows),
            _ => Err("schedule-decide/invalid-platform"),
        },
        Some(_) => Err("schedule-decide/invalid-platform"),
    }
}

/// Roots the caller says it **observed** to be case-sensitive.
///
/// Each row states the root and whether it was observed; `observed: false` is
/// "we looked and it is not" or "we did not look", and both fold. Only a
/// stated observation lifts the fold, and only under that root.
fn read_case_sensitive_roots(
    value: Option<&Value>,
    mut normalizer: Normalizer,
) -> Result<Normalizer, &'static str> {
    let rows = match value {
        None | Some(Value::Null) => return Ok(normalizer),
        Some(Value::Array(rows)) => rows,
        Some(_) => return Err("schedule-decide/invalid-case-sensitive-roots"),
    };
    for row in rows {
        let row = row
            .as_object()
            .ok_or("schedule-decide/invalid-case-sensitive-root")?;
        let root = text(
            row.get("root"),
            "schedule-decide/invalid-case-sensitive-root",
        )?;
        if flag(
            row.get("observed"),
            "schedule-decide/invalid-case-sensitive-root",
        )? {
            normalizer = normalizer.with_case_sensitive_root(&root);
        }
    }
    Ok(normalizer)
}

fn read_aliases(value: Option<&Value>) -> Result<Normalizer, &'static str> {
    let mut normalizer = Normalizer::new();
    let items = match value {
        None | Some(Value::Null) => return Ok(normalizer),
        Some(Value::Array(items)) => items,
        Some(_) => return Err("schedule-decide/invalid-aliases"),
    };
    for item in items {
        let row = item
            .as_object()
            .ok_or("schedule-decide/invalid-alias-row")?;
        let alias = text(row.get("alias"), "schedule-decide/invalid-alias")?;
        let canon = text(row.get("canon"), "schedule-decide/invalid-alias")?;
        normalizer = normalizer.with_alias(&alias, &canon);
    }
    Ok(normalizer)
}

/// The measured per-model capacity. Absent is an empty table, which is the
/// kernel's "no model is supported" — never an invented parallelism number.
fn read_capacities(value: Option<&Value>) -> Result<Capacity, &'static str> {
    let mut capacity = Capacity::new();
    let rows = match value {
        None | Some(Value::Null) => return Ok(capacity),
        Some(Value::Object(rows)) => rows,
        Some(_) => return Err("schedule-decide/invalid-capacities"),
    };
    for (model, limit) in rows {
        if model.trim().is_empty() {
            return Err("schedule-decide/invalid-capacities");
        }
        // A limit is a counted number of concurrent writers: not a float, not
        // a string of one, and not negative. Zero is a stated zero — a model
        // the caller measured as having no room — and defers.
        let limit = limit
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .ok_or("schedule-decide/invalid-capacity")?;
        capacity = capacity.with_model(model, limit);
    }
    Ok(capacity)
}

/// A declared role. A label only: it grants nothing, which is why the two
/// permissions are read separately and are required.
fn role(value: Option<&Value>) -> Result<Role, &'static str> {
    match value.and_then(Value::as_str) {
        Some("architect") => Ok(Role::Architect),
        Some("builder") => Ok(Role::Builder),
        Some("tester") => Ok(Role::Tester),
        Some("analyst") => Ok(Role::Analyst),
        Some("logger") => Ok(Role::Logger),
        Some("reviewer") => Ok(Role::Reviewer),
        Some(_) | None => Err("schedule-decide/invalid-role"),
    }
}

/// What the trusted controller has explicitly permitted each actor to do.
/// Both permissions are required on every row: an omitted `may_write` is not
/// `false` by politeness, it is a row nobody filled in, and this module will
/// not decide which it meant.
fn read_capabilities(value: Option<&Value>) -> Result<Vec<ActorCapability>, &'static str> {
    let mut out = Vec::new();
    let items = match value {
        None | Some(Value::Null) => return Ok(out),
        Some(Value::Array(items)) => items,
        Some(_) => return Err("schedule-decide/invalid-capabilities"),
    };
    let mut seen = BTreeSet::new();
    for item in items {
        let row = item
            .as_object()
            .ok_or("schedule-decide/invalid-capability-row")?;
        let actor = text(row.get("actor"), "schedule-decide/invalid-actor")?;
        if !seen.insert(actor.clone()) {
            // Two descriptions of one actor is two answers to one question.
            return Err("schedule-decide/duplicate-capability");
        }
        out.push(ActorCapability {
            actor: ActorId(actor),
            role: role(row.get("role"))?,
            may_write: flag(row.get("may_write"), "schedule-decide/invalid-capability")?,
            may_review: flag(row.get("may_review"), "schedule-decide/invalid-capability")?,
        });
    }
    Ok(out)
}

/// The caller's isolation proof. Absent is the kernel's `Unverified` — no
/// proof supplied — which defers; this module verifies nothing itself.
fn isolation(value: Option<&Value>) -> Result<IsolationProof, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(IsolationProof::Unverified),
        Some(Value::String(word)) => match word.as_str() {
            "unverified" => Ok(IsolationProof::Unverified),
            "worktree_only" => Ok(IsolationProof::WorktreeOnly),
            // `proven` needs its evidence, so it is never a bare word.
            _ => Err("schedule-decide/invalid-isolation"),
        },
        Some(Value::Object(row)) => match row.get("kind").and_then(Value::as_str) {
            Some("proven") => Ok(IsolationProof::Proven {
                evidence: text(row.get("evidence"), "schedule-decide/invalid-isolation")?,
            }),
            Some("worktree_only") => Ok(IsolationProof::WorktreeOnly),
            Some("unverified") => Ok(IsolationProof::Unverified),
            Some(_) | None => Err("schedule-decide/invalid-isolation"),
        },
        Some(_) => Err("schedule-decide/invalid-isolation"),
    }
}

/// A list of opaque keys. Absent is an empty list: a task that states no
/// write targets asks for no write scope, which is a statement, not a gap.
fn keys(value: Option<&Value>, error: &'static str) -> Result<Vec<String>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(text(Some(item), error)?);
            }
            Ok(out)
        }
        Some(_) => Err(error),
    }
}

/// own2 (Wave24Review): every declared write is checked here, against the
/// alias table it will be resolved with, and a row whose claim cannot be made
/// comparable is refused by name instead of being scheduled.
///
/// Three named reasons, one per finding:
///
/// * `schedule-decide/alias-cycle` — the table rewrites forever (`a -> b`,
///   `b -> a`). Not a loop and not a silent stop at some depth.
/// * `schedule-decide/invalid-write-path` — the path holds `..`, so it is not
///   pre-resolved: `b/x` and `a/../b/x` are one file written two ways, and
///   comparing them segment-wise made them two claims.
/// * a **case** difference is not refused — it conflicts
///   ([`PathKey::overlaps`]), because on macOS and Windows those are one file.
fn read_ready(
    value: Option<&Value>,
    described: &BTreeSet<String>,
    normalizer: &Normalizer,
) -> Result<Vec<ReservationRequest>, &'static str> {
    let items = match value {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(items)) => items,
        Some(_) => return Err("schedule-decide/invalid-ready"),
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let row = item
            .as_object()
            .ok_or("schedule-decide/invalid-ready-row")?;
        let attempt = row
            .get("attempt")
            .and_then(Value::as_object)
            .ok_or("schedule-decide/invalid-attempt")?;
        let writer = text(row.get("writer"), "schedule-decide/invalid-actor")?;
        let reviewer = text(row.get("reviewer"), "schedule-decide/invalid-actor")?;
        // The one fact this boundary refuses rather than passes on: the kernel
        // reads silence about an actor as "keeps holding", which is a rule
        // about live reservations and not a statement of permission. An
        // undescribed writer or reviewer would therefore be scheduled as if it
        // were capable.
        for actor in [&writer, &reviewer] {
            if !described.contains(actor) {
                return Err("schedule-decide/capability-not-stated");
            }
        }
        out.push(ReservationRequest {
            task_id: text(row.get("task_id"), "schedule-decide/invalid-task-id")?,
            attempt: Attempt {
                owner: ActorId(text(attempt.get("owner"), "schedule-decide/invalid-actor")?),
                seq: attempt
                    .get("seq")
                    .and_then(Value::as_u64)
                    .ok_or("schedule-decide/invalid-attempt")?,
            },
            writer: ActorId(writer),
            reviewer: ActorId(reviewer),
            model: ModelId(text(row.get("model"), "schedule-decide/invalid-model")?),
            writes: checked_writes(row.get("writes"), normalizer)?,
            services: keys(row.get("services"), "schedule-decide/invalid-service")?,
            isolation: isolation(row.get("isolation"))?,
        });
    }
    Ok(out)
}

/// The row's declared writes, each one resolvable under the stated aliases.
fn checked_writes(
    value: Option<&Value>,
    normalizer: &Normalizer,
) -> Result<Vec<String>, &'static str> {
    let writes = keys(value, "schedule-decide/invalid-write")?;
    for write in &writes {
        match normalizer.normalize(write) {
            Ok(_) => {}
            Err(AliasFault::Cycle) => return Err("schedule-decide/alias-cycle"),
            Err(AliasFault::NotNormalised) => return Err("schedule-decide/invalid-write-path"),
        }
    }
    Ok(writes)
}

// ----------------------------------------------------------------- rendering

/// One resource key as an opaque tag: the sha-256 of a canonical rendering,
/// prefixed by kind. A caller can match a tag against its own keys; nobody
/// else learns a path or a service name from it.
fn key_json(key: &ResourceKey) -> Value {
    let (kind, material) = match key {
        ResourceKey::Write(path) => ("write", format!("write:{}", path.0.join("/"))),
        ResourceKey::Service(name) => ("service", format!("service:{name}")),
    };
    json!({"kind": kind, "tag": crate::snapshot::sha256(material.as_bytes())})
}

/// Which stated ready row a task id belongs to. The scheduler is built fresh
/// per call, so every holder it names is a row of this very batch.
fn position_of(task_id: &str, ready: &[ReservationRequest]) -> Option<usize> {
    ready.iter().position(|r| r.task_id == task_id)
}

fn role_name(role: Role) -> &'static str {
    match role {
        Role::Architect => "architect",
        Role::Builder => "builder",
        Role::Tester => "tester",
        Role::Analyst => "analyst",
        Role::Logger => "logger",
        Role::Reviewer => "reviewer",
    }
}

/// Why a row was not scheduled, under the kernel's own names. Every variant is
/// listed; no wildcard arm.
fn reason_json(reason: &DeferReason, ready: &[ReservationRequest]) -> Value {
    let mut out = Map::new();
    let name = match reason {
        DeferReason::ResourceHeld {
            key,
            holder_task,
            only_under_fold,
        } => {
            out.insert("key".to_string(), key_json(key));
            out.insert("holder".to_string(), json!(position_of(holder_task, ready)));
            // own3: the over-refusal has its own name. Two spellings that are
            // one file only under the case fold are deferred — the controller's
            // rule — and the answer says that is why, so a user can tell it
            // from a real overlap and can state an observed case-sensitive
            // root if the fold is wrong here.
            if *only_under_fold {
                "resource_held_only_under_fold"
            } else {
                "resource_held"
            }
        }
        DeferReason::IsolationNotProven { detail } => {
            out.insert("detail".to_string(), json!(detail));
            "isolation_not_proven"
        }
        DeferReason::ReviewerIsAuthor { .. } => "reviewer_is_author",
        DeferReason::UnsupportedModel { .. } => "unsupported_model",
        DeferReason::OverCapacity { limit, .. } => {
            out.insert("limit".to_string(), json!(limit));
            "over_capacity"
        }
        DeferReason::NotReadmitted { key, holder_task } => {
            out.insert("key".to_string(), key_json(key));
            out.insert("holder".to_string(), json!(position_of(holder_task, ready)));
            "not_readmitted"
        }
        DeferReason::WriterNotPermitted { role, .. } => {
            out.insert("role".to_string(), json!(role_name(*role)));
            "writer_not_permitted"
        }
    };
    out.insert("reason".to_string(), json!(name));
    Value::Object(out)
}

/// The answer. Granted and deferred rows are both named by their position in
/// the stated ready list, so every row of the question has exactly one answer
/// and no caller identifier crosses back.
fn render(outcome: &ScheduleOutcome, ready: &[ReservationRequest]) -> Value {
    let granted: Vec<Value> = outcome
        .granted
        .iter()
        .map(|r| {
            json!({
                "task": position_of(&r.task_id, ready),
                "scope": r.scope.iter().map(key_json).collect::<Vec<_>>(),
            })
        })
        .collect();
    let deferred: Vec<Value> = outcome
        .deferred
        .iter()
        .map(|d| {
            let mut row = Map::new();
            row.insert("task".to_string(), json!(position_of(&d.task_id, ready)));
            if let Value::Object(reason) = reason_json(&d.reason, ready) {
                row.extend(reason);
            }
            // `Deferred::resume_when` is **not** rendered. It is the
            // kernel's human-readable resume condition and it embeds the
            // holder's task id ("holder task <id> releases..."), so sending it
            // on would echo a caller string — which this boundary does not do,
            // not even helpfully. What it says is carried structurally
            // instead: the reason by name, and the holder by position.
            Value::Object(row)
        })
        .collect();
    json!({
        "section": "C04",
        "granted": granted,
        "deferred": deferred,
    })
}
