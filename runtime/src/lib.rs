//! `aigentry_runtime` — internal, offline JSON Lines engine used by local tests.
//!
//! Nothing here is a published interface: no CLI, MCP, SDK or HTTP semantics
//! of the existing Node packages are changed or re-implemented by this crate.

#![forbid(unsafe_code)]

pub mod backup;
pub mod candidate_verdict;
pub mod candidate_verdict_op;
// Capture inventory, in alphabetical position.
// What a stated capability amounts to, and its JSON boundary. A judgement
// over facts the caller supplies; nothing is contacted and nothing is read.
pub mod capability;
pub mod capability_op;
pub mod capture_store;
pub mod capture_store_op;
// The durable claim table. Ungated on purpose: the Unix primitives are
// behind `#[cfg(unix)]` inside the file and the trait answers
// `TableFault::UnsupportedOnPlatform` elsewhere. Placed between two ungated
// declarations so no gate moves.
pub mod claim_store;
pub mod cli_route;
pub mod consent_plan;
pub mod consent_plan_op;
pub mod context;
// Credential gating, between `context` and `diagnostics`.
// Unix-only, and gated here rather than at its call sites: it rests on the
// journal, which rests on `0700` modes, `O_EXCL` creation and `fsync`. An
// ungated declaration does not fail on Windows where it is used — it fails
// the whole crate, so the job gets no library and no answer at all, instead
// of `unknown_op` for the few names that need a journal.
#[cfg(unix)]
pub mod convert_progress;
// Unix-only, and gated here rather than at its call sites: it rests on the
// journal, which rests on `0700` modes, `O_EXCL` creation and `fsync`. An
// ungated declaration does not fail on Windows where it is used — it fails
// the whole crate, so the job gets no library and no answer at all, instead
// of `unknown_op` for the few names that need a journal.
#[cfg(unix)]
pub mod convert_progress_op;
pub mod credential_gate;
pub mod credential_gate_op;
pub mod diagnostics;
pub mod downgrade_plan;
pub mod events;
// A pure kernel and its JSON boundary: what a failed attempt was, told apart
// from what merely did not finish. Nothing is read — no file, no clock, no
// network — so neither is gated to a platform.
pub mod failure;
pub mod failure_op;
pub mod gates;
pub mod init_diagnosis;
pub mod init_diagnosis_op;
pub mod install_steps;
pub mod install_steps_op;
pub mod isolation;
// The admission op. It is declared, and it has no arm below: its entry point
// needs a `&mut dyn ClaimTable` from whoever owns the table, and the generic
// route owns none. It writes, so it stays off the route's allow-list as well,
// by the same rule that keeps `backup-state` off it.
pub mod isolation_admit_op;
// The integrity slice. `integrity_scope` is the per-target-kind
// table the op reads: an unread kind permits nothing, which is the condition
// on this name being reachable at all.
pub mod integrity;
pub mod integrity_op;
pub mod integrity_scope;
// The departure record. It writes a durable journal row, so it
// keeps an engine arm and never joins the generic route.
// Unix-only, and gated here rather than at its call sites: it rests on the
// journal, which rests on `0700` modes, `O_EXCL` creation and `fsync`. An
// ungated declaration does not fail on Windows where it is used — it fails
// the whole crate, so the job gets no library and no answer at all, instead
// of `unknown_op` for the few names that need a journal.
#[cfg(unix)]
pub mod departure_op;
// The usage fold.
pub mod usage_aggregate;
pub mod usage_aggregate_op;
// The observation record, kernel only: the Rust op is withdrawn, a Node
// adapter writes the record and the engine only reads it, so there is no arm
// to add.
// Unix-only, and gated here rather than at its call sites: it rests on the
// journal, which rests on `0700` modes, `O_EXCL` creation and `fsync`. An
// ungated declaration does not fail on Windows where it is used — it fails
// the whole crate, so the job gets no library and no answer at all, instead
// of `unknown_op` for the few names that need a journal.
#[cfg(unix)]
pub mod observation_record;
// Storage protection, kernel only: its op module is not staged, and a name
// with no module to route to is worse than its absence.
pub mod isolation_op;
pub mod ownership;
pub mod ownership_op;
pub mod storage_protection;
// Project context, immediately before `precheck`.
pub mod project_context;
pub mod project_context_op;
// Memory query, kernel only: its `memory_query_op.rs` is not staged.
// Declared so the kernel is compiled and its invariants are checked; it has no
// arm and no pin, because without the op there is nothing to route to.
pub mod memory_query;
// Who a deliberation's participants are, and what a confirmation of one
// amounts to. Decisions over facts the caller states; nothing is contacted.
// Unix-only for the same reason as the journal it rests on: without the gate
// here a Windows build fails for the whole crate rather than for this module.
#[cfg(unix)]
pub mod participant_confirmation;
// Unix-only by what it rests on, like the module above it.
#[cfg(unix)]
pub mod participant_selection;
// Unix-only for the same reason as the journal it rests on: without the gate
// here a Windows build fails for the whole crate rather than for this module.
#[cfg(unix)]
pub mod participant_selection_op;
// Whether an HTTP request is admissible against what the caller declared.
// The op decides; it sends nothing and opens no socket.
// What a handoff between two attempts would take, decided from stated facts.
pub mod handoff;
pub mod handoff_op;
pub mod http_request;
pub mod http_request_op;
pub mod precheck;
pub mod project_plan;
pub mod project_plan_op;
pub mod proof_report;
pub mod proof_report_op;
// A read-only query kernel and its boundary: it answers over the records the
// caller hands it and opens nothing of its own.
pub mod query;
pub mod query_op;
pub mod reconcile;
pub mod reconcile_op;
pub mod records;
pub mod resume_plan;
// The resume kernel's JSON boundary. An unread fact answers blocked; it is
// never defaulted into a resume.
pub mod resume_plan_op;
pub mod roots;
pub mod roots_op;
// The delivery slice, re-cut and accepted: a delivery is adjudicated only
// against the receipt that names the session, a row is settled only by the
// holder of its binding, and the departure is marked before either arm
// settles anything, so a delivery that was handed over never reads as one
// that never left.
//
// Unix-only for the same reason as the rest of the seam: it rests on the
// journal, and an ungated declaration of a module that reaches it fails the
// whole crate on a target without one.
#[cfg(unix)]
pub mod session_deliver_op;
pub mod session_link;
// Unix-only, and gated here rather than at its call sites: it rests on the
// journal, which rests on `0700` modes, `O_EXCL` creation and `fsync`. An
// ungated declaration does not fail on Windows where it is used — it fails
// the whole crate, so the job gets no library and no answer at all, instead
// of `unknown_op` for the few names that need a journal.
#[cfg(unix)]
pub mod session_plan_op;
// Unix-only, and gated here rather than at its call sites: it rests on the
// journal, which rests on `0700` modes, `O_EXCL` creation and `fsync`. An
// ungated declaration does not fail on Windows where it is used — it fails
// the whole crate, so the job gets no library and no answer at all, instead
// of `unknown_op` for the few names that need a journal.
#[cfg(unix)]
pub mod session_wind_down_op;
pub mod setup_flow;
pub mod setup_flow_op;
pub mod snapshot;
pub mod status_checks;
pub mod status_checks_op;
pub mod sync_state;
pub mod tasks;
pub mod transport;
pub mod wire;

// Attempt-evidence readers. Private on purpose: these are internal to this
// engine's op table, they export no package surface, and nothing outside the
// crate may construct or drive them. `session_client` holds the session types
// and the client; `session_check` holds the shared record check that
// `session-check` reads evidence with; `provider` holds the provider run and
// its outcome vocabulary.
#[cfg(unix)]
#[doc(hidden)]
pub mod host;
mod provider;
mod session_check;
mod session_client;

pub use wire::serve;

use serde_json::Value;

/// The op table of this engine. Extracted from `main` so the routing decision
/// can be checked without starting a process, and so a future integration can
/// supply its own `dispatch` to [`serve`] instead.
///
/// Unknown ops stop here with a stable category; no handler body runs.
///
/// Each domain module keeps its own op names and its own error vocabulary; the
/// table only decides which one owns the op, and never rewrites its answer.
pub fn route(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "echo" => Ok(echo(payload)),
        "diagnose" => diagnostics::dispatch(op, payload),
        "context" => context::dispatch(op, payload),
        // Project context.
        "project-context" => project_context_op::dispatch(op, payload),
        "snapshot" | "receipt" => snapshot::dispatch(op, payload),
        "audit" => gates::dispatch(op, payload),
        "ready" => tasks::dispatch(op, payload),
        "events-query" => events::dispatch(op, payload),
        "handoff-next" => handoff_next(payload),
        "precheck" => precheck::dispatch(op, payload),
        "sync-decide" => sync_state::dispatch(payload),
        "cli-route" => cli_route_decision(payload),
        "record-decide" => records::dispatch(payload),
        "session-link" => session_link_answer(payload),
        "backup-state" => backup::dispatch(payload),
        // Both of these read evidence that was already gathered and classify
        // it. Neither authorizes, starts, contacts or stops anything, and an
        // answer from either never means the action it describes happened.
        "provider-result" => provider::dispatch(payload),
        "session-check" => session_check::dispatch(payload),
        // Credential gating.
        "credential-gate" => credential_gate_op::dispatch(payload),
        "downgrade-decide" => downgrade_plan::dispatch(payload),
        // REC02 step 3's progress record. Unlike every other arm here,
        // this one **writes to disk**: it is deliberately absent from the
        // generic CLI route's allow-list, and the dedicated adapter is how the
        // product reaches it. It still authorizes, starts, contacts and stops
        // nothing, converts nothing and decides nothing.
        #[cfg(unix)]
        "convert-progress" => convert_progress_op::dispatch(op, payload),
        // Boundary ops. Each names its own kernel and nothing else: the arm
        // is a rendering, with no translation and no decision of its own,
        // exactly as the unit that owns it writes it. Like the two
        // above, none of these authorizes, starts, contacts or stops anything,
        // and an answer never means the action it describes happened.
        "candidate-verdict" => candidate_verdict_op::dispatch(op, payload),
        "consent-plan" => consent_plan_op::dispatch(op, payload),
        "init-diagnosis" => init_diagnosis_op::dispatch(op, payload),
        "install-steps" => install_steps_op::dispatch(op, payload),
        "isolation" => isolation_op::dispatch(op, payload),
        "project-plan" => project_plan_op::dispatch(op, payload),
        // The first-use proof report. It reports over facts a holder
        // states and nothing else — it issues nothing, spends nothing, stores
        // nothing and never serialises a `Permit`. Placed in the position its
        // own request names, and off the generic route: a name joins that list
        // only on the engine reviewer's ACCEPT, and the product verb is held.
        "proof-report" => proof_report_op::dispatch(op, payload),
        "setup-flow" => setup_flow_op::dispatch(op, payload),
        "status-checks" => status_checks_op::dispatch(op, payload),
        // Both decide and neither acts: one names the participants a
        // deliberation has, the other says whether a request is admissible.
        // Off the generic route, each by its own unit's request as well.
        #[cfg(unix)]
        "participant-select" => participant_selection_op::dispatch(op, payload),
        "http-request" => http_request_op::dispatch(op, payload),
        // A classifier over the digests and sizes the caller
        // states: it opens nothing and reads no file of its own.
        "integrity-check" => integrity_op::dispatch(op, payload),
        // The same shape over usage records.
        "usage-aggregate" => usage_aggregate_op::handle(payload),
        // This one writes: the row is the point, which is why
        // the name is engine-only.
        #[cfg(unix)]
        "session-departure" => departure_op::dispatch(payload),
        // A rendering: it authorises, starts, contacts and
        // stops nothing, and an answer from it never means anything happened.
        "capture-inventory" => capture_store_op::dispatch(op, payload),
        // Three decision ops, each exactly as the unit that owns it writes
        // it. An engine arm is not a CLI verb: `root-resolve` is on the
        // generic route because its review accepted it, while
        // `schedule-decide` and `resume-decide` are reachable only from here
        // and are refused by the route until their fixed versions are staged.
        // Both sets are pinned by one test in `tests/op_surface.rs`.
        "root-resolve" => roots_op::dispatch(op, payload),
        "schedule-decide" => ownership_op::dispatch(op, payload),
        "resume-decide" => reconcile_op::dispatch(op, payload),
        // The first op that reaches `host`. It starts nothing: see the
        // module note on why its backend attempting nothing is an honest
        // unknown rather than a simulation. Off the generic route, because no
        // session op is on it.
        #[cfg(unix)]
        "session-plan" => session_plan_op::dispatch(payload),
        // The second session slice: detach, release, stop, confirm_stop.
        // Off the generic route, like every session op.
        #[cfg(unix)]
        "session-wind-down" => session_wind_down_op::dispatch(payload),
        // The third session slice, back after its re-cut and engine-only.
        // The defects that took it off the surface are closed: the create
        // receipt is compared field by field, only the holder of a row's
        // binding settles it, and the departure is marked before either arm
        // adjudicates. It writes durable rows, so it stays off the generic
        // route whatever a later review says about it.
        #[cfg(unix)]
        "session-deliver" => session_deliver_op::dispatch(payload),
        #[cfg(unix)]
        "session-observe" => session_deliver_op::observe(payload),
        // Two pure kernels, each reached through its own boundary. Both
        // decide over facts the caller states and reach nothing: no file, no
        // clock, no network. Off the generic route — the words these
        // boundaries answer in are still their own and provisional, and a
        // provisional vocabulary must not become a public name.
        "resume-plan" => resume_plan_op::dispatch(op, payload),
        "failure" => failure_op::dispatch(op, payload),
        // Three more pure kernels behind their own boundaries, engine-only
        // for the same reason: each is reachable to the engine's callers and
        // to no generic route, which is the route reviewer's ruling to make
        // and not these units' to assume.
        "capability" => capability_op::dispatch(op, payload),
        "handoff" => handoff_op::dispatch(op, payload),
        // The query boundary has **no arm**, deliberately: `events.rs` pins
        // that the bare name `query` routes nowhere, so taking the name here
        // would settle a question between two owners by fiat. The modules
        // are compiled and their cases run; a caller holding the engine
        // reaches `query_op::dispatch` directly, which is what engine-only
        // means. One line restores the arm once the name is ruled on.
        // The platform answer. These four names exist in this engine and are
        // routed on Unix; on a target without the journal they are not
        // available. Saying that is not the same as `unknown_op`, which a
        // caller reads as a typo and retries or reports as a client bug. A
        // name the engine owns and cannot serve here says so, so the caller
        // can tell "wrong word" from "right word, wrong platform" without
        // guessing. The two withdrawn delivery names are deliberately absent:
        // they have no arm on any target, so `unknown_op` is honest for them.
        #[cfg(not(unix))]
        "convert-progress" => Err("op_not_available_on_platform"),
        #[cfg(not(unix))]
        "session-departure" => Err("op_not_available_on_platform"),
        #[cfg(not(unix))]
        "session-plan" => Err("op_not_available_on_platform"),
        #[cfg(not(unix))]
        "session-wind-down" => Err("op_not_available_on_platform"),
        #[cfg(not(unix))]
        "participant-select" => Err("op_not_available_on_platform"),
        #[cfg(not(unix))]
        "session-deliver" => Err("op_not_available_on_platform"),
        #[cfg(not(unix))]
        "session-observe" => Err("op_not_available_on_platform"),
        _ => Err("unknown_op"),
    }
}

/// Read-only query of the measured handoff transition table.
///
/// Answers `{"next":[…]}` from [`transport::allowed_targets`] alone: no store
/// is touched, nothing is written, and a status the transport layer does not
/// model is refused rather than invented.
fn handoff_next(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload.as_object().ok_or("payload_must_be_object")?;
    let status = obj
        .get("status")
        .and_then(Value::as_str)
        .ok_or("status_must_be_string")?;
    let from = transport::HandoffStatus::parse(status).ok_or("unknown_status")?;
    let next: Vec<Value> = transport::allowed_targets(from)
        .iter()
        .map(|s| Value::from(s.as_str()))
        .collect();
    Ok(serde_json::json!({ "next": next }))
}

/// The only handler: return the payload exactly as it was received.
fn echo(payload: &Value) -> Value {
    payload.clone()
}

// SANDBOX-ONLY (task 1384) — provisional, NOT delivered.
//
// Both modules below are reachable only so the offline integration target can
// exercise them. Whether either becomes public crate API, and whether `route()`
// ever gains a `policy` or `lease` op, are separate decisions that have NOT
// been taken: `route()` above offers **no** op for either module, and none is
// proposed here. `#[doc(hidden)]` keeps them out of the published surface so
// that wanting an external test cannot, by itself, widen the API.
//
// Neither module is wired to the JS writer path. No CLI, MCP, SDK or HTTP
// semantics change.

/// Provisional, sandbox-only. See the note above; no `route()` op is offered.
#[doc(hidden)]
pub mod policy;

/// Provisional, sandbox-only. See the note above; no `route()` op is offered.
///
/// Unix-only by construction — it rests on `0700` modes, `uid`, `(dev, ino)`
/// and advisory file locks — so it is gated rather than allowed to turn the
/// whole crate, whose own compat suite is about portability, into a Unix-only
/// build.
#[cfg(unix)]
#[doc(hidden)]
pub mod writer;

// Action staleness: pure decision code, no clock, no file, no mode and no
// fsync, so both are ungated. They sit *before* the doc comment below so the
// `#[cfg(unix)]` on the journal stays on the journal.
pub mod action_state;
pub mod action_state_op;

/// The at-most-once gate in front of an external action (C09, G05-06).
///
/// Unix-only by construction for the same reasons as `writer`: it rests on
/// `0700` modes, `O_EXCL` creation and `fsync` of a file and its parent
/// directory. It records only that an attempt's action was started and whether
/// it was confirmed — never a payload, a prompt or a credential — and it never
/// performs the action it guards.
#[cfg(unix)]
#[doc(hidden)]
pub mod attempt_store;

/// The answer `attempt_store` records, apart from the store that records it.
/// Plain data with no platform in it, so a module that only reads the answer
/// is not taken off Windows by the store's `0700`/`O_EXCL`/`fsync`
/// requirements.
pub mod attempt_dispatch;

/// The `cli-route` op: hand the words and the terminal flag to the B02 route
/// kernel and return **its** decision, rendered field for field.
///
/// This route decides nothing. It parses no words, knows no verb, resolves no
/// binary and reads no environment: the payload is the whole input, the
/// kernel's `Decision` is the whole output, and nothing here reinterprets it.
/// Rendering is needed only because the kernel carries no serializer — every
/// name below is the kernel's own.
///
/// Nothing is switched over by this route existing: the hub's router keeps
/// deciding real invocations, and no adapter, bin or hub file is touched.
fn cli_route_decision(payload: &Value) -> Result<Value, &'static str> {
    use cli_route::{Invocation, Terminal};

    let obj = payload.as_object().ok_or("payload_must_be_object")?;
    let words = match obj.get("words") {
        None => Vec::new(),
        Some(Value::Array(items)) => {
            let mut words = Vec::with_capacity(items.len());
            for item in items {
                words.push(item.as_str().ok_or("words_must_be_strings")?.to_string());
            }
            words
        }
        Some(_) => return Err("words_must_be_array"),
    };
    let terminal = match obj.get("terminal") {
        None => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => return Err("terminal_must_be_boolean"),
    };
    let invocation = Invocation::new(
        words,
        if terminal {
            Terminal::Attached
        } else {
            Terminal::Detached
        },
    );
    Ok(render_cli_decision(&cli_route::route(&invocation)))
}

/// Render the kernel's `Decision` as JSON. A transcription, not a judgement:
/// every name is the kernel's own and no field is combined, defaulted or
/// dropped. `exit` is `null` exactly when the kernel says the sub-command
/// decides the status — never 0, which would be a number this layer invented.
fn render_cli_decision(decision: &cli_route::Decision) -> Value {
    use cli_route::{Channel, Routed};
    use serde_json::json;

    let channel = match decision.channel {
        Channel::Stdout => "stdout",
        Channel::Stderr => "stderr",
        Channel::Inherited => "inherited",
    };
    let mut out = json!({
        "exit": decision.exit.code(),
        "exit_decided_here": decision.exit.code().is_some(),
        "channel": channel,
        // These two fields have real names, so the arm no longer formats
        // `Debug` to build a wire value. The strings are the same ones, which
        // the pin test for them proves: it is unchanged and still passes.
        "runs": decision.runs().name(),
        "usage_error": decision.is_usage_error(),
    });
    let map = out.as_object_mut().expect("object");
    match &decision.routed {
        Routed::Help(topic) => {
            map.insert("route".into(), "help".into());
            map.insert("topic".into(), render_help_topic(*topic));
        }
        Routed::Query(query) => {
            map.insert("route".into(), "query".into());
            map.insert("query".into(), render_query(query));
        }
        Routed::Service(plan) => {
            map.insert("route".into(), "service".into());
            map.insert("service".into(), render_service(plan));
        }
        Routed::SubCommand(sub) => {
            map.insert("route".into(), "sub_command".into());
            map.insert(
                "sub_command".into(),
                json!({
                    "component": sub.component.word(),
                    "sub": sub.sub,
                    "args": sub.args,
                }),
            );
        }
        Routed::Usage(usage) => {
            map.insert("route".into(), "usage".into());
            map.insert(
                "usage".into(),
                json!({
                    "refusal": usage.refusal.name(),
                    "offending": usage.offending,
                    "syntax": usage.syntax,
                }),
            );
        }
    }
    out
}

fn render_port(port: &cli_route::PortChoice) -> Value {
    match port {
        cli_route::PortChoice::Unstated => Value::Null,
        cli_route::PortChoice::Stated(port) => Value::from(*port),
    }
}

fn render_help_topic(topic: cli_route::HelpTopic) -> Value {
    use cli_route::HelpTopic;
    use serde_json::json;
    match topic {
        HelpTopic::Overview => json!({ "kind": "overview" }),
        HelpTopic::Verb(verb) => json!({ "kind": "verb", "name": verb }),
        HelpTopic::Component(component) => {
            json!({ "kind": "component", "name": component.word() })
        }
    }
}

fn render_query(query: &cli_route::Query) -> Value {
    use cli_route::QueryKind;
    serde_json::json!({
        "kind": match query.kind { QueryKind::Status => "status", QueryKind::Doctor => "doctor" },
        "json": query.json,
        "port": render_port(&query.port),
        "workspace": query.workspace,
        "budget_ms": query.budget_ms,
    })
}

fn render_service(plan: &cli_route::ServicePlan) -> Value {
    use cli_route::{Confirmation, ServiceOp};
    serde_json::json!({
        "op": match plan.op { ServiceOp::Start => "start", ServiceOp::Restart => "restart" },
        "target": plan.target.component().word(),
        "target_named": plan.target_named,
        "port": render_port(&plan.port),
        "workspace": plan.workspace,
        "confirmation": match plan.confirmation {
            Confirmation::NotNeeded => "not_needed",
            Confirmation::Granted => "granted",
            Confirmation::Required => "required",
        },
        // The kernel's own guard, reported as it answers it.
        "actionable": plan.actionable(),
    })
}

// ------------------------------------------------------- C06: session-link

/// Hand one request to the session-link kernel and return its answer.
///
/// **Read-only.** This arm observes and, when an intent is stated, asks the
/// kernel what that intent would plan. It contacts no session backend and it
/// neither stops nor reconnects anything: a `plan` in the answer is what the
/// caller *may ask for*, never something that happened. The kernel decides —
/// every name below is its own, nothing is combined, defaulted or dropped, and
/// a refusal is reported as the kernel's own refusal.
fn session_link_answer(payload: &Value) -> Result<Value, &'static str> {
    use serde_json::json;

    let obj = payload.as_object().ok_or("payload_must_be_object")?;
    let request = read_link_request(obj)?;
    let view = match session_link::observe(&request) {
        Ok(view) => view,
        Err(refusal) => return Ok(json!({ "refused": render_link_refusal(refusal) })),
    };
    let mut answer = render_link_view(&view);
    if let Some(raw) = obj.get("intent") {
        let intent = read_link_intent(raw)?;
        let planned = match session_link::decide_intent(&request, &intent) {
            Ok(planned) => render_link_plan(&planned),
            Err(refusal) => json!({ "refused": render_link_refusal(refusal) }),
        };
        answer
            .as_object_mut()
            .expect("the view renders as an object")
            .insert("plan".to_string(), planned);
    }
    Ok(answer)
}

fn link_str<'a>(
    obj: &'a serde_json::Map<String, Value>,
    key: &str,
    missing: &'static str,
) -> Result<&'a str, &'static str> {
    obj.get(key).and_then(Value::as_str).ok_or(missing)
}

fn read_link_target(raw: &Value) -> Result<session_link::Target, &'static str> {
    let obj = raw.as_object().ok_or("target_must_be_object")?;
    Ok(session_link::Target {
        host: link_str(obj, "host", "target_host_must_be_string")?.to_string(),
        session_id: link_str(obj, "session_id", "target_session_id_must_be_string")?.to_string(),
        generation: obj
            .get("generation")
            .and_then(Value::as_u64)
            .ok_or("target_generation_must_be_integer")?,
    })
}

fn read_attempt_ref(raw: &Value) -> Result<session_link::AttemptRef, &'static str> {
    let obj = raw.as_object().ok_or("attempt_must_be_object")?;
    Ok(session_link::AttemptRef {
        task: link_str(obj, "task", "attempt_task_must_be_string")?.to_string(),
        attempt: link_str(obj, "attempt", "attempt_attempt_must_be_string")?.to_string(),
    })
}

fn read_result_ref(raw: &Value) -> Result<session_link::ResultRef, &'static str> {
    let obj = raw.as_object().ok_or("result_must_be_object")?;
    Ok(session_link::ResultRef {
        id: link_str(obj, "id", "result_id_must_be_string")?.to_string(),
        attempt: read_attempt_ref(obj.get("attempt").ok_or("result_attempt_is_required")?)?,
    })
}

/// Ownership as the caller states it. An absent or unrecognised statement is
/// `Unstated`, which the kernel holds on — this layer never promotes it.
fn read_link_ownership(raw: Option<&Value>) -> Result<session_link::Ownership, &'static str> {
    use session_link::Ownership;

    let Some(raw) = raw else {
        return Ok(Ownership::Unstated);
    };
    let obj = raw.as_object().ok_or("ownership_must_be_object")?;
    match link_str(obj, "kind", "ownership_kind_must_be_string")? {
        "unstated" => Ok(Ownership::Unstated),
        "protected" => Ok(Ownership::Protected),
        "not_owned" => Ok(Ownership::NotOwned),
        // link1: ownership evidence names the session it was observed for, and
        // the identity is required. Absent is not "this one" — a caller that
        // does not say which session its receipt is about has not presented
        // evidence about any session.
        "owned_by" => Ok(Ownership::OwnedBy {
            attempt: read_attempt_ref(obj.get("attempt").ok_or("ownership_attempt_is_required")?)?,
            identity: read_link_target(
                obj.get("identity")
                    .ok_or("ownership_identity_is_required")?,
            )?,
        }),
        _ => Err("ownership_kind_unknown"),
    }
}

fn read_link_observation(raw: &Value) -> Result<session_link::Observation, &'static str> {
    use session_link::Observation as O;

    let obj = raw.as_object().ok_or("observation_must_be_object")?;
    let kind = link_str(obj, "kind", "observation_kind_must_be_string")?;
    if kind == "generation_unknown" {
        return Ok(O::GenerationUnknown {
            host: link_str(obj, "host", "observation_host_must_be_string")?.to_string(),
            session_id: link_str(obj, "session_id", "observation_session_id_must_be_string")?
                .to_string(),
        });
    }
    let target = read_link_target(obj.get("target").ok_or("observation_target_is_required")?)?;
    match kind {
        "link_opened" => Ok(O::LinkOpened { target }),
        "link_closed" => Ok(O::LinkClosed { target }),
        "activity_seen" => Ok(O::ActivitySeen { target }),
        "viewer_closed" => Ok(O::ViewerClosed { target }),
        // **c6g**: this attempt asked the service to stop the session, stated
        // on the request rather than the answer. Readable here because without
        // it a caller can state only `stop_confirmed`, and the kernel would
        // then be asked to settle a stop nobody asked for — which it now
        // refuses as `stop_not_requested`.
        "stop_requested" => Ok(O::StopRequested { target }),
        "stop_confirmed" => Ok(O::StopConfirmed { target }),
        "result_seen" => Ok(O::ResultSeen {
            target,
            result: read_result_ref(obj.get("result").ok_or("observation_result_is_required")?)?,
        }),
        _ => Err("observation_kind_unknown"),
    }
}

fn read_link_request(
    obj: &serde_json::Map<String, Value>,
) -> Result<session_link::LinkRequest, &'static str> {
    let observations = match obj.get("observations") {
        None => Vec::new(),
        Some(Value::Array(items)) => {
            let mut seen = Vec::with_capacity(items.len());
            for item in items {
                seen.push(read_link_observation(item)?);
            }
            seen
        }
        Some(_) => return Err("observations_must_be_array"),
    };
    Ok(session_link::LinkRequest {
        asker: read_attempt_ref(obj.get("asker").ok_or("asker_is_required")?)?,
        approved_host: link_str(obj, "approved_host", "approved_host_must_be_string")?.to_string(),
        current: read_link_target(obj.get("current").ok_or("current_is_required")?)?,
        ownership: read_link_ownership(obj.get("ownership"))?,
        observations,
    })
}

fn read_link_intent(raw: &Value) -> Result<session_link::Intent, &'static str> {
    use session_link::Intent;

    let obj = raw.as_object().ok_or("intent_must_be_object")?;
    let target = read_link_target(obj.get("target").ok_or("intent_target_is_required")?)?;
    match link_str(obj, "kind", "intent_kind_must_be_string")? {
        "reconnect" => Ok(Intent::Reconnect { target }),
        "cancel" => Ok(Intent::Cancel { target }),
        "close" => Ok(Intent::Close { target }),
        // All five kernel intents are readable here. This op
        // reserves nothing and performs no IO: it asks the kernel what an
        // intent *would* plan and renders the answer. Reading a plan for typing
        // is therefore safe, and withholding it only hid `send_input` — the one
        // plan whose `Settlement` could not be read at all before this.
        //
        // **The typing gate is not here and is not weakened by this.** It is
        // enforced where an action is *named*: `SessionHost::deliver` and
        // `::submit` ask the kernel under their own `Typing` part,
        // and the wind-down op gates its verbs before naming one. A plan is
        // what a caller may ask for, never a permission it can replay.
        "type" => Ok(Intent::Type {
            target,
            part: read_typing_part(obj)?,
        }),
        "confirm_stop" => Ok(Intent::ConfirmStop { target }),
        _ => Err("intent_kind_unknown"),
    }
}

/// Which half of typing. Required and never defaulted: the kernel names the
/// two parts separately because they are two different acts, so guessing one
/// would answer a question the caller did not ask.
fn read_typing_part(
    obj: &serde_json::Map<String, Value>,
) -> Result<session_link::Typing, &'static str> {
    match link_str(obj, "part", "intent_part_must_be_string")? {
        "deliver" => Ok(session_link::Typing::Deliver),
        "submit" => Ok(session_link::Typing::Submit),
        _ => Err("intent_part_unknown"),
    }
}

fn render_link_target(target: &session_link::Target) -> Value {
    serde_json::json!({
        "host": target.host,
        "session_id": target.session_id,
        "generation": target.generation,
    })
}

fn render_link_field(field: session_link::LabelField) -> &'static str {
    use session_link::LabelField as F;
    match field {
        F::Task => "task",
        F::Attempt => "attempt",
        F::Host => "host",
        F::SessionId => "session_id",
        F::Owner => "owner",
        F::ResultId => "result_id",
    }
}

fn render_link_refusal(refusal: session_link::Refusal) -> Value {
    use serde_json::json;
    use session_link::Refusal as R;

    let name = match refusal {
        R::LabelNotPermitted(field) => {
            return json!({ "reason": "label_not_permitted", "field": render_link_field(field) })
        }
        R::ForeignHost => "foreign_host",
        R::RemoteGeneration => "remote_generation",
        R::ForeignSession => "foreign_session",
        R::ForeignTask => "foreign_task",
        R::GenerationUnstated => "generation_unstated",
        R::OwnershipUnstated => "ownership_unstated",
        R::ProtectedSession => "protected_session",
        R::OutOfOrder => "out_of_order",
        R::AlreadyEnded => "already_ended",
        R::ResultForAnotherAttempt => "result_for_another_attempt",
        // c6c's three new refusals. A transcription: each name is the kernel's.
        R::NotLinked => "not_linked",
        R::LinkDetached => "link_detached",
        R::CancelHeld => "cancel_held",
        // c6e2's two. Still a transcription: each name is the kernel's.
        R::LinkReleasedForTyping => "link_released_for_typing",
        R::StopNotConfirmed => "stop_not_confirmed",
        // c6g. See `host.rs::link_refusal_code` for the distinction.
        R::StopNotRequested => "stop_not_requested",
        // link1's two. A transcription, like the rest: `session_not_owned` is
        // "looked, no row"; `ownership_for_another_session` is "a receipt, for
        // something else". Neither is `ownership_unstated`, which is "could
        // not look".
        R::SessionNotOwned => "session_not_owned",
        R::OwnershipForAnotherSession => "ownership_for_another_session",
    };
    json!({ "reason": name })
}

fn render_link_plan(planned: &session_link::Planned) -> Value {
    use serde_json::json;
    use session_link::Planned as P;

    let (action, target) = match planned {
        P::ReattachExisting { target } => ("reattach_existing", target),
        // c6e2: the stop now carries its own condition. It is rendered as a
        // separate field below rather than folded into the action name, so a
        // caller reads "which action" and "under what condition" apart.
        P::RequestStop { target, .. } => ("request_stop", target),
        P::ReleaseOwnLink { target } => ("release_own_link", target),
        P::SendInput { target, .. } => ("send_input", target),
        P::StopSettled { target } => ("stop_settled", target),
    };
    // Whether anything is coming back. The
    // kernel already answers this and nothing asked it: `ReleaseOwnLink` and
    // `StopSettled` are `NothingToSend`, so a caller that waits for a service
    // answer on every plan but `stop_settled` waits forever. Taken from
    // `Planned::settlement()` — the kernel's own judgement, matched exhaustively
    // there with no wildcard, so a sixth variant cannot default to "awaits".
    let mut out = json!({
        "action": action,
        "target": render_link_target(target),
        "settlement": planned.settlement().name(),
    });
    if let P::RequestStop { condition, .. } = planned {
        out["condition"] = json!(condition.name());
    }
    if let P::SendInput { part, .. } = planned {
        out["part"] = json!(part.name());
    }
    out
}

fn render_link_view(view: &session_link::LinkView) -> Value {
    use serde_json::json;
    use session_link::{Activity, Completion, Connection, NextAction as N};

    let connection = match view.connection {
        Connection::Unlinked => "unlinked",
        Connection::Linked => "linked",
        Connection::Detached => "detached",
        Connection::Ended => "ended",
    };
    let activity = match view.activity {
        Activity::Unobserved => json!({ "state": "unobserved" }),
        Activity::Seen { at_index } => json!({ "state": "seen", "at_index": at_index }),
        Activity::Idle => json!({ "state": "idle" }),
    };
    let completion = match &view.completion {
        Completion::NoResult => json!({ "state": "no_result" }),
        Completion::Completed { evidence } => json!({
            "state": "completed",
            "evidence": {
                "id": evidence.id,
                "attempt": { "task": evidence.attempt.task, "attempt": evidence.attempt.attempt },
            },
        }),
    };
    let next: Vec<&str> = view
        .next
        .iter()
        .map(|action| match action {
            N::OpenLink => "open_link",
            N::Reconnect => "reconnect",
            N::ReadScreen => "read_screen",
            N::SendInput => "send_input",
            N::Cancel => "cancel",
            N::CloseLink => "close_link",
            N::ReleaseOwnedLink => "release_owned_link",
            N::ConfirmStop => "confirm_stop",
        })
        .collect();
    let quarantined: Vec<Value> = view
        .quarantined
        .iter()
        .map(|(at, refusal)| json!({ "at_index": at, "refused": render_link_refusal(*refusal) }))
        .collect();
    let holds: Vec<Value> = view.holds.iter().map(|r| render_link_refusal(*r)).collect();
    json!({
        "connection": connection,
        "activity": activity,
        "completion": completion,
        "quarantined": quarantined,
        "next": next,
        "holds": holds,
        // The stop-requested field, rendered. The kernel's view
        // carries `stop_requested` (`session_link.rs:518`) and this renderer
        // dropped it, so a caller could read the whole view and still not learn
        // whether a stop was ever asked for — the one fact that tells
        // "the service has not answered" from "nobody asked". Found by the
        // case below asking the link route for it and getting `null`.
        //
        // It is the kernel's own boolean, passed through: this renderer decides
        // nothing and, being part of a view, it is a report and not a
        // permission — `confirm_stop` is still gated in `next` by the kernel.
        "stop_requested": view.stop_requested,
    })
}
