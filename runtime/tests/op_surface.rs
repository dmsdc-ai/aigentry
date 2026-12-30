//! The engine's operation set, pinned — and the CLI route's allow-list, which
//! is a narrower thing and must stay narrower.
//!
//! Module declarations and route arms reach `lib.rs` from staged proposals;
//! the op table is the one place where
//! such a line becomes reachable surface, so it is pinned here rather than
//! trusted to review. Nothing in this file starts a process, opens a socket or
//! runs the product.

use serde_json::json;

/// Every op `route()` answers, exactly. **Adding, removing or renaming an op
/// without updating this list fails the test below.**
const PINNED_OPS: &[&str] = &[
    "echo",
    "diagnose",
    "context",
    // Project context, engine-only. Its unit offers "after `memory-query`, or
    // after `context`"; the memory-query op is not in this tree (below), so it
    // goes after `context`.
    "project-context",
    "snapshot",
    "receipt",
    "audit",
    "ready",
    "events-query",
    "handoff-next",
    "precheck",
    // G8's sync-state kernel, added exactly as
    // `g8-lib.patch` proposes — the module line and one arm, in the position the
    // patch puts it. Old expectation: the list went straight from "precheck" to
    // "cli-route" and there was no `sync-decide` op. One name, one call, no
    // translation of the kernel's answer here.
    "sync-decide",
    // B02's route decision kernel. The arm passes the
    // words and the terminal flag to `cli_route::route` and renders its
    // decision field for field; it decides nothing, and nothing is switched
    // over — the hub's router still decides real invocations.
    "cli-route",
    // Added with the records module, exactly as
    // `c2-lib.patch` proposes, in the position the patch puts it. The kernel is
    // under static review, and a revision would replace `records.rs` only, so
    // the arm stays minimal — one name, one call, no translation of its answer
    // here.
    "record-decide",
    // C06's session-link kernel, reachable read-only.
    // Old expectation: the list ended at "session-check" with no session-link
    // op at all — the module was not even declared. The arm observes and, when
    // an intent is stated, asks the kernel what that intent would plan; it
    // contacts no session backend and stops or reconnects nothing.
    "session-link",
    "backup-state",
    "provider-result",
    "session-check",
    // Credential gating, engine-only, between `"session-check"` and
    // `"downgrade-decide"` where its unit puts it.
    "credential-gate",
    // G7's downgrade-plan kernel, added exactly as
    // `g7-lib.patch` proposes and in the position the patch puts it — after
    // `session-check`, last before the unknown arm. Old expectation: the list
    // ended at `"session-check"` and there was no `downgrade-decide` op.
    "downgrade-decide",
    // The conversion progress record, added exactly as its unit names it and in the position that
    // request puts it — immediately after `downgrade-decide`. Old expectation:
    // the list went straight on and `convert-progress` was no op at all. The
    // arm is engine-only on purpose: **the op writes to disk**, so it is not on
    // the generic CLI route's allow-list.
    "convert-progress",
    // Eight boundary ops, each added exactly as its own unit names it, in
    // alphabetical order after
    // `downgrade-decide` and before the unknown arm. Old expectation: the list
    // ended at `"downgrade-decide"` and none of these eight was an op at all —
    // `route` answered `unknown_op` for every one of them, measured against
    // the sealed predecessor tree.
    //
    // This list is now the **complete** arm set, which is the point: the test
    // below compares it against the arms parsed out of `lib.rs`, so an arm can
    // be neither added nor dropped silently. 31 names from 30 arms — `snapshot`
    // and `receipt` share one arm, and that is the only arm with two names.
    "candidate-verdict",
    "consent-plan",
    "init-diagnosis",
    "install-steps",
    "isolation",
    "project-plan",
    // The first-use proof report, read-only and storing
    // nothing of its own. **Not on the generic CLI route** — a name joins that
    // list only on the engine reviewer's ACCEPT, and the product verb is held.
    "proof-report",
    "setup-flow",
    "status-checks",
    // `integrity-check` and `usage-aggregate` are
    // pure classifiers over caller-supplied facts and join the generic route
    // below; `session-departure` writes a durable journal row and never can.
    // Two more engine arms, neither on the generic route: one decides which
    // participants a deliberation has, the other admits an HTTP request
    // against what the caller declared. Both are off the route by their own
    // units' own request as well as by the rule.
    "participant-select",
    "http-request",
    "integrity-check",
    "usage-aggregate",
    "session-departure",
    // Capture inventory, engine-only. Beside `"status-checks"`, as the
    // unit's own request says and as the route order demands: appended at
    // the end this list fails with `the op table changed`.
    "capture-inventory",
    // Four arms, and the surface each one gained is named here because the
    // assertion message demands it:
    //
    // - `root-resolve` — accepted on review, so it is also on the generic CLI
    //   route.
    // - `schedule-decide` — review asked for a fix. Engine arm only; the
    //   route refuses it.
    // - `resume-decide` — review asked for a fix. Engine arm only; the route
    //   refuses it.
    // - `session-plan` — never on the generic route. The arm is how the
    //   dedicated adapter reaches it.
    //
    // Each is written exactly as the unit that owns it proposes.
    "root-resolve",
    "schedule-decide",
    "resume-decide",
    "session-plan",
    // The wind-down slice (detach, release, stop, confirm_stop). Also never
    // on the generic route.
    "session-wind-down",
    // The third session slice is back, engine-only: the defects that took it
    // off the surface are closed and the re-cut is accepted. Reachable from
    // the engine, never from the generic route.
    "session-deliver",
    "session-observe",
    // Two pure kernels with their boundary ops. Neither reads a file, a
    // clock or the network, and neither is on the generic route: a boundary
    // whose vocabulary is still provisional must not become a public name.
    "resume-plan",
    "failure",
    // Three more of the same shape: a capability judgement, a read-only
    // query and a handoff plan. Each decides over facts its caller states,
    // reaches nothing, and is engine-only.
    "capability",
    "handoff",
];

/// The arm count itself, pinned separately from the names. A second name added
/// to an existing arm would leave the name list looking longer while the arm
/// count stayed put; pinning both says which of the two changed.
///
/// A unit that adds an arm states the count it expects against the tree it was
/// written on. Those numbers cannot be taken literally once several such units
/// are merged: each counted its own arm against the same older base, so the
/// merged total is the base plus the number of arms, not the largest of the
/// expectations. This constant is the merged total, and it is allowed to go
/// down: an arm withdrawn until its slice is re-cut lowers it.
const PINNED_ARM_COUNT: usize = 46;

fn lib_source() -> String {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs");
    std::fs::read_to_string(path).expect("lib.rs is readable")
}

/// The text of `route`'s body, from the source of `lib.rs`.
///
/// Line endings are normalised before anything is looked for. A checkout may
/// store the file with CRLF — that is the default on Windows — and the end of
/// the function is then `\r\n}\r\n`. Reading the source is about what the
/// source says, not about how the checkout stored it.
fn route_body(src: &str) -> String {
    let src = src.replace("\r\n", "\n");
    src.split_once("pub fn route(")
        .expect("route exists")
        .1
        .split_once("\n}\n")
        .expect("route ends")
        .0
        .to_string()
}

/// The string literals the `route` match arms dispatch on, read from the source
/// rather than from behaviour: a *new* op is invisible to any probe that only
/// asks about the ops it already knows.
fn ops_in_route() -> Vec<String> {
    let src = lib_source();
    let body = route_body(&src);
    let body = body.as_str();
    let mut ops = Vec::new();
    for line in body.lines() {
        let line = line.trim();
        // Only the arms themselves: `"op" | "op2" => handler(..),`.
        let Some((head, _)) = line.split_once("=>") else {
            continue;
        };
        if line.starts_with("//") || !head.contains('"') {
            continue;
        }
        // A platform-refusal arm adds no surface: it serves no op, it says that
        // a name this engine owns is not available on this target. The names
        // are already pinned from the arms that do route them.
        if line.contains("op_not_available_on_platform") {
            continue;
        }
        for piece in head.split('|') {
            let piece = piece.trim();
            if let Some(name) = piece.strip_prefix('"').and_then(|p| p.strip_suffix('"')) {
                ops.push(name.to_string());
            }
        }
    }
    ops
}

/// The number of named match arms in `route`, counted the same way — one per
/// source line that dispatches on at least one string literal. The `_` arm is
/// not counted: it names no op.
fn arms_in_route() -> usize {
    let src = lib_source();
    route_body(&src)
        .lines()
        .map(str::trim)
        .filter(|line| !line.starts_with("//"))
        .filter(|line| !line.contains("op_not_available_on_platform"))
        .filter(|line| match line.split_once("=>") {
            Some((head, _)) => head.contains('"'),
            None => false,
        })
        .count()
}

#[test]
fn the_engines_operation_set_is_exactly_the_pinned_list() {
    let found = ops_in_route();
    let pinned: Vec<String> = PINNED_OPS.iter().map(|s| s.to_string()).collect();
    assert_eq!(
        found, pinned,
        "the op table changed: update PINNED_OPS deliberately, in the same \
         commit, and say which route gained or lost surface"
    );
}

/// The complete arm list, counted. An arm can be neither added nor dropped
/// silently: the names are pinned above and the number of `=>` arms is pinned
/// here, both read from `lib.rs` source rather than from behaviour.
#[test]
fn the_route_has_exactly_the_pinned_number_of_arms() {
    assert_eq!(
        arms_in_route(),
        PINNED_ARM_COUNT,
        "the number of route arms changed: update PINNED_ARM_COUNT deliberately \
         and say which arm was added or dropped"
    );
    // And the two pins agree about the one arm that carries two names.
    assert_eq!(
        PINNED_OPS.len(),
        PINNED_ARM_COUNT + 1,
        "exactly one arm (`snapshot` | `receipt`) may carry two names"
    );
}

#[test]
fn every_pinned_op_is_answered_and_anything_else_is_unknown() {
    // The behavioural half: a pinned op must still be *routed*. What the
    // handler then says about an empty payload is its own business — only
    // `unknown_op` means the table does not own the name.
    for op in PINNED_OPS {
        let answer = aigentry_runtime::route(op, &json!({}));
        assert_ne!(
            answer.err(),
            Some("unknown_op"),
            "{op} is pinned but no longer routed"
        );
    }
    for stranger in [
        "cli_route",
        "cli",
        "route",
        "records",
        "record",
        "record_decide",
        "session_link",
        "sync_state",
        "downgrade_plan",
        "downgrade-plan",
        "sync-state",
        "session-link-decide",
        "backup",
        "backup_state",
        "backupstate",
        // `isolation`, `project-plan` and `status-checks` used to sit in this
        // list — they were modules with no arm. All three gained an arm, so
        // they moved up into PINNED_OPS and their *underscore* spellings
        // stay here: the route owns the hyphen form and no other.
        "project_plan",
        "status_checks",
        "candidate_verdict",
        "consent_plan",
        "init_diagnosis",
        "install_steps",
        "setup_flow",
        "policy",
        "lease",
        "",
    ] {
        assert_eq!(
            aigentry_runtime::route(stranger, &json!({})).err(),
            Some("unknown_op"),
            "{stranger:?} must not be routed"
        );
    }
}

/// The delivery slice is reachable again, and only from the engine.
///
/// It was withdrawn entirely — not merely kept off the allow-list — while
/// four defects stood against it: a delivery adjudicated against a session
/// no receipt named, a row settled from a caller-stated field, no arm for
/// the ending it was meant to record, and a delivery that timed out reading
/// as one that never left. The re-cut closes them and was accepted, so the
/// two names are arms again. **Reachable is not allow-listed**: the slice
/// writes durable rows, and the set-equality case below is what keeps it off
/// the generic route.
///
/// Written against the route rather than the module, because that is where
/// the question is: a caller asking by name must get past `unknown_op`.
#[test]
fn the_delivery_slice_is_reachable_from_the_engine_and_not_from_the_route() {
    for name in ["session-deliver", "session-observe"] {
        assert_ne!(
            aigentry_runtime::route(name, &json!({})).err(),
            Some("unknown_op"),
            "{name:?} is an engine arm again: answering unknown_op would mean \
             the arm was dropped"
        );
        assert!(
            ENGINE_ONLY_OPS.contains(&name),
            "{name:?} must stay engine-only: it writes durable rows"
        );
        assert!(
            !ROUTE_OPS.contains(&name),
            "{name:?} must not be on the generic route"
        );
    }
}

/// **Superseded, deliberately, and recorded rather than deleted.** Until p4j3
/// this test said that `isolation`, `project_plan` and `status_checks` were
/// declarations only and gained **no** op — their proposals had asked for
/// `pub mod` and nothing else. Eight later units ask for an arm each,
/// including those three, so that statement is now false by
/// decision and not by drift.
///
/// What survives is the part that was never about those three: a kernel is
/// reached under the name its own patch writes, and the *module path* is not a
/// name a caller may use. The underscore spellings are checked as strangers
/// above; here the hyphen form is checked to be the only reachable one.
#[test]
fn each_wave29_kernel_is_reached_under_its_patchs_name_only() {
    let found = ops_in_route();
    for (op, module) in [
        ("candidate-verdict", "candidate_verdict"),
        ("consent-plan", "consent_plan"),
        ("init-diagnosis", "init_diagnosis"),
        ("install-steps", "install_steps"),
        ("project-plan", "project_plan"),
        ("setup-flow", "setup_flow"),
        ("status-checks", "status_checks"),
    ] {
        assert!(found.iter().any(|f| f == op), "{op} is the patch's name");
        assert!(
            !found.iter().any(|f| f == module),
            "{module} is a module path, not an op name"
        );
    }
    // `isolation` has no hyphen to get wrong: op and module read alike, and the
    // op is the one the patch names. h7op2 re-cuts it and asks for this same
    // pin, which it already satisfies.
    assert!(found.iter().any(|f| f == "isolation"));
    // **What the eight patch requests ask about the declaration-only list.**
    // Each of a5op2, a7op2 and h7op2 states that its own op "is no longer
    // declaration-only", naming an older list
    // `["isolation", "project-plan", "project_plan", "status-checks"]` and
    // removing itself from it. Taken together — and with ownership_op2 and
    // roots_op2 reaching `ownership.rs` and `roots.rs` — **nothing is left on
    // it**: every kernel here is now reached under its op's own name. That is
    // asserted directly rather than as three separate subtractions, because
    // three patches each removing one entry from the same list cannot be
    // applied literally without the last one winning.
    for module in ["project_plan", "status_checks", "ownership", "roots"] {
        assert!(
            !found.iter().any(|f| f == module),
            "{module} is a module path and must never be an op name"
        );
    }
    assert!(
        found.iter().any(|op| op == "backup-state"),
        "backup is the one earlier proposal that did ask for a route arm"
    );
}

// ---------------------------------------------------------------- CLI route

fn allowed_ops_block() -> String {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("adapter/cli.mjs");
    let src = std::fs::read_to_string(path).expect("cli.mjs is readable");
    let after = src
        .split_once("export const ALLOWED_OPS")
        .expect("the allow-list exists")
        .1;
    after
        .split_once("])")
        .expect("the allow-list is closed")
        .0
        .to_string()
}

/// The op names on the allow-list, read as names rather than as substrings of
/// the block. Comment lines are skipped, because the block's comments mention
/// ops the list deliberately does **not** contain and a substring test cannot
/// tell the two apart.
fn allowed_op_names() -> Vec<String> {
    allowed_ops_block()
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .flat_map(|line| {
            line.split('\'')
                .skip(1)
                .step_by(2)
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .collect()
}

/// The CLI route is an allow-list, not a mirror of the engine. `backup-state`
/// writes state, so it stays off that list: adding the engine op does not add
/// a CLI verb, and this test is what keeps the two from drifting together.
#[test]
fn the_cli_allow_list_still_refuses_backup_state() {
    let block = allowed_ops_block();
    assert!(
        block.contains("'precheck'"),
        "the block really is the allow-list: {block}"
    );
    assert!(
        !block.contains("backup"),
        "backup-state must not be reachable from the CLI route: {block}"
    );
    // And the engine op the CLI refuses is one the engine really does have, so
    // this is a refusal rather than a name that never existed.
    assert!(ops_in_route().iter().any(|op| op == "backup-state"));
}

/// Session ops do not belong on the generic route.
///
/// A session op acts on a live session through a viewer, and the generic
/// runtime route has no viewer and no way to acquire one; a `session-*` name
/// on this allow-list would advertise a verb the route cannot honour. The
/// dedicated adapter, asked for separately, is the only entry those ops get.
///
/// This pin is the whole family, not one name, and it bites today:
/// `session-plan` has an engine arm in this tree, and this is what keeps it
/// off the route.
///
/// **The one `session-` name that stays** is `session-check`, and it stays for
/// the reason written beside it in `cli.mjs`: it is a pure classifier over
/// session facts the *caller* already observed, and it creates, delivers to
/// and stops nothing. The line this test draws is therefore between reporting
/// on a session and acting on one — not the spelling of the prefix — so it is
/// written as an allow-list of the session names permitted, which fails for
/// any new one rather than only for the names known today.
#[test]
fn the_cli_allow_list_refuses_every_acting_session_op() {
    let block = allowed_ops_block();
    assert!(
        block.contains("'precheck'"),
        "the block really is the allow-list: {block}"
    );
    let session_ops: Vec<String> = allowed_op_names()
        .into_iter()
        .filter(|op| op.starts_with("session"))
        .collect();
    assert_eq!(
        session_ops,
        vec!["session-check".to_string()],
        "only the read-only evidence check may be reachable from the generic \
         route; every acting session op goes through the dedicated adapter"
    );
}

// ------------------------------------------------------- C06: session-link

/// The route hands the request over and returns the kernel's own answer. The
/// comparison is against the kernel called directly on the same request, so
/// this proves a passthrough rather than agreeing with a second opinion.
#[test]
fn the_session_link_route_returns_the_kernels_own_view() {
    use aigentry_runtime::session_link::{AttemptRef, LinkRequest, Observation, Ownership, Target};

    let target = Target {
        host: "host-a".to_string(),
        session_id: "sess-1".to_string(),
        generation: 7,
    };
    let asker = AttemptRef {
        task: "t-1".to_string(),
        attempt: "a-1".to_string(),
    };
    let direct = aigentry_runtime::session_link::observe(&LinkRequest {
        asker: asker.clone(),
        approved_host: "host-a".to_string(),
        current: target.clone(),
        ownership: Ownership::OwnedBy {
            attempt: asker,
            identity: target.clone(),
        },
        observations: vec![Observation::LinkOpened {
            target: target.clone(),
        }],
    })
    .expect("the kernel answers");

    let answer = aigentry_runtime::route(
        "session-link",
        &json!({
            "asker": { "task": "t-1", "attempt": "a-1" },
            "approved_host": "host-a",
            "current": { "host": "host-a", "session_id": "sess-1", "generation": 7 },
            "ownership": { "kind": "owned_by", "attempt": { "task": "t-1", "attempt": "a-1" },
                           "identity": { "host": "host-a", "session_id": "sess-1", "generation": 7 } },
            "observations": [
                { "kind": "link_opened",
                  "target": { "host": "host-a", "session_id": "sess-1", "generation": 7 } }
            ],
            "intent": { "kind": "close",
                        "target": { "host": "host-a", "session_id": "sess-1", "generation": 7 } }
        }),
    )
    .expect("the route answers");

    assert_eq!(answer["connection"], json!("linked"));
    assert_eq!(
        answer["holds"],
        json!(Vec::<serde_json::Value>::new()),
        "the kernel held nothing, and the route invents no hold"
    );
    assert_eq!(
        direct.next.len(),
        answer["next"].as_array().expect("next is a list").len(),
        "every action the kernel listed is reported, and no extra one"
    );
    // The intent is answered as a *plan*: what may be asked for, not an effect.
    assert_eq!(answer["plan"]["action"], json!("release_own_link"));
}

/// An unstated ownership holds, and the route promotes nothing: the answer is
/// the kernel's hold, not a refusal this layer invented.
#[test]
fn the_session_link_route_reports_the_kernels_hold_unchanged() {
    let answer = aigentry_runtime::route(
        "session-link",
        &json!({
            "asker": { "task": "t-1", "attempt": "a-1" },
            "approved_host": "host-a",
            "current": { "host": "host-a", "session_id": "sess-1", "generation": 7 },
            "intent": { "kind": "close",
                        "target": { "host": "host-a", "session_id": "sess-1", "generation": 7 } }
        }),
    )
    .expect("the route answers");

    assert_eq!(
        answer["plan"]["refused"]["reason"],
        json!("ownership_unstated")
    );
}

// ------------------------------------------- cli-route's rendered names

/// The `cli-route` arm's two rendered fields, `runs` and `usage.refusal`.
///
/// This used to assert `format!("{value:?}")` — the kernel's `Debug` — while
/// both enums have real `name()` methods and
/// `lib.rs` renders *those* (`:199`, `:237`). The pin therefore guarded the one
/// side the route does not use, and the old claim that it "is unchanged and
/// still passes" was true and proved nothing about the wire. It now asserts
/// `name()`, the very string the route emits.
///
/// Measured, not assumed. Renaming
/// `Runs::name`'s `component(telepty)` arm to `component(tty)` changed the op's
/// output and left **all 8 tests in this file green** under the old pin; the
/// new pin fails on it. A correction to the review's example: renaming
/// `"nothing"` to `"none"` *was* caught under the old pin — not by any of the
/// 22 `Debug` assertions, but by the single real route call at the end of this
/// test, which exercises that one variant. So the gap was every variant except
/// `Runs::Nothing`, and the `Debug` loop never closed any of it.
///
/// Every variant of both enums is listed, and both `name()` methods have one
/// arm per variant with no default arm, so a new variant fails to compile and a
/// rename fails here.
#[test]
fn the_cli_route_rendered_names_are_pinned_for_every_variant() {
    use aigentry_runtime::cli_route::{Component, Refusal, Runs, Service};

    let runs = [
        (Runs::Nothing, "nothing"),
        (Runs::Component(Component::Aterm), "component(aterm)"),
        (Runs::Component(Component::Telepty), "component(telepty)"),
        (Runs::Component(Component::Devkit), "component(devkit)"),
        (Runs::Component(Component::Brain), "component(brain)"),
        (
            Runs::Component(Component::Deliberation),
            "component(deliberation)",
        ),
        (
            Runs::Component(Component::Orchestrator),
            "component(orchestrator)",
        ),
        (Runs::Component(Component::Logger), "component(logger)"),
        (Runs::Service(Service::Telepty), "service(telepty)"),
        (
            Runs::Service(Service::Orchestrator),
            "service(orchestrator)",
        ),
    ];
    for (value, pinned) in runs {
        assert_eq!(
            value.name(),
            pinned,
            "the `runs` field is this name — the very string the route emits"
        );
    }

    let refusals = [
        (Refusal::UnknownCommand, "UnknownCommand"),
        (Refusal::UnknownOption, "UnknownOption"),
        (Refusal::OptionNeedsValue, "OptionNeedsValue"),
        (Refusal::OptionTakesNoValue, "OptionTakesNoValue"),
        (Refusal::UnexpectedArgument, "UnexpectedArgument"),
        (Refusal::MissingServiceTarget, "MissingServiceTarget"),
        (Refusal::NoSuchOperation, "NoSuchOperation"),
        (Refusal::WorkspaceNotApplicable, "WorkspaceNotApplicable"),
        (
            Refusal::ConfirmationNotApplicable,
            "ConfirmationNotApplicable",
        ),
        (Refusal::NoSuchHelpTopic, "NoSuchHelpTopic"),
        (Refusal::ValueOutOfRange, "ValueOutOfRange"),
        (Refusal::SubWordRequired, "SubWordRequired"),
    ];
    for (value, pinned) in refusals {
        assert_eq!(
            value.name(),
            pinned,
            "the `usage.refusal` field is this name — the very string the route emits"
        );
    }

    // And the route really does answer with one of them, so these are the
    // strings a caller sees rather than two unrelated lists.
    let answer = aigentry_runtime::route("cli-route", &json!({ "words": ["nonsense-verb"] }))
        .expect("the route answers");
    assert_eq!(answer["usage"]["refusal"], json!("UnknownCommand"));
    assert_eq!(answer["runs"], json!("nothing"));
}

// ------------------------------------------- session-link's rendered names

/// The same pin for the `session-link` arm's `connection` field.
///
/// **A correction to the premise.** The dispatch expected this arm to render
/// `Connection` from `Debug`; it does not, and never did — it has matched every
/// variant explicitly from the start, and `grep '{:?}'` over `lib.rs` finds
/// nothing at all. So a *rename* in the kernel cannot pass silently here: the
/// match has no default arm, and a renamed or added variant fails to compile.
///
/// What is still wrong is whose words these are: `"unlinked"`, `"linked"`,
/// `"detached"`, `"ended"` were chosen by the entry, for a vocabulary it does
/// not own, so the kernel cannot change its own answer without the entry
/// agreeing, and cannot tell from its own source what callers see. The names
/// request is filed with the vocabulary's owner and these are pinned
/// meanwhile, one case per variant, reading through the route.
#[test]
fn the_session_link_connection_names_are_pinned_for_every_variant() {
    // Each row: the observations that reach that state, and the pinned string.
    let opened = json!({ "kind": "link_opened", "target": link_target() });
    let closed = json!({ "kind": "link_closed", "target": link_target() });
    let stopped = json!({ "kind": "stop_confirmed", "target": link_target() });
    for (observations, pinned) in [
        (json!([]), "unlinked"),
        (json!([opened.clone()]), "linked"),
        (json!([opened.clone(), closed]), "detached"),
        (json!([opened, stopped]), "ended"),
    ] {
        let answer = aigentry_runtime::route(
            "session-link",
            &json!({
                "asker": { "task": "t-1", "attempt": "a-1" },
                "approved_host": "host-a",
                "current": link_target(),
                "ownership": { "kind": "owned_by",
                               "attempt": { "task": "t-1", "attempt": "a-1" },
                               "identity": { "host": "host-a", "session_id": "sess-1", "generation": 7 } },
                "observations": observations,
            }),
        )
        .expect("the route answers");
        assert_eq!(
            answer["connection"], pinned,
            "the connection field is this string: {answer}"
        );
    }
}

fn link_target() -> serde_json::Value {
    json!({ "host": "host-a", "session_id": "sess-1", "generation": 7 })
}

// ------------------------------- the two ALLOWED_OPS sets, pinned together

/// **Every name on the generic CLI route, and nothing else.**
///
/// This list used to hold only the reviewed *decision* ops, and the
/// test below only ever asked `ROUTE_OPS ⊆ allowed`. The reviewer's input —
/// add `'sync-decide'` to `ALLOWED_OPS` — left the suite green, with an op no
/// verdict covers on the generic route: exactly the drift this file says it
/// exists to stop. So the list is now the **whole** allow-list and the test
/// asserts set **equality**, which is the only shape under which a name added
/// on either side has to be added here too, in front of a reviewer.
///
/// The read-only queries come first; they predate the verdict rule and are not
/// decision ops. Then the ops whose module the reviewer accepted.
const ROUTE_OPS: &[&str] = &[
    "ready",
    "handoff-next",
    "diagnose",
    "context",
    "audit",
    "precheck",
    "events-query",
    "provider-result",
    "session-check",
    "candidate-verdict",
    "isolation",
    // roots_op: ACCEPT.
    "root-resolve",
    // Only because the fixed cut of its module and op is placed here, and
    // the review of that cut is ACCEPT.
    "init-diagnosis",
    // Four of the five re-cut ops are ACCEPT and join the route here, each
    // on its own verdict and no other, with the fix in each case at
    // `project_plan_op.rs:141` + `project_plan.rs:357`,
    // `status_checks_op.rs:107-112`, `setup_flow.rs:820`, and
    // `consent_plan_op.rs:115` + `consent_plan.rs:266`.
    "project-plan",
    "status-checks",
    "setup-flow",
    "consent-plan",
    // The fifth re-cut op joins, and only now. The defect against
    // `install-steps` is closed in both halves — `read_steps:258-261` errors
    // on an absent *and* an empty list, and `judge_run:673` refuses a
    // zero-step run with `NoStepsStated` and `local_usable: false` — and the
    // cut placed here carries that fix (`install_steps_op.rs:271-272`,
    // `install_steps.rs:686`), adding only `Child::Terminated` to the kernel.
    // Nothing else joined the route with it.
    "install-steps",
    // Both are pure classifiers over facts the caller supplies,
    // with no `fs`, `env`, `Command` or clock in either module, so neither can
    // make anything happen by being reachable. `integrity-check` joins only
    // now that the per-target-kind scope table is in the tree: without it an
    // unread kind permitted everything, and that was the condition on its
    // name. How long the allow-list is after these two is not written here:
    // a number in a comment drifts silently. The case below counts the names
    // it parses out of the adapter and asserts the figure.
    "integrity-check",
    "usage-aggregate",
];

/// Engine arm only, refused by the generic route: the reviewer's verdict is
/// FIX and no fixed version is staged. Each name here really is an op, which
/// is what makes its absence from the allow-list a refusal rather than a name
/// that never existed.
const ENGINE_ONLY_OPS: &[&str] = &[
    // The two decision ops whose verdict is FIX.
    "schedule-decide",
    "resume-decide",
    // Two accepted gap units, engine arms only. `convert-progress` writes
    // records to disk, so it is off the route by the same rule that keeps
    // `backup-state` off it, not merely pending a verdict. `proof-report` is
    // read-only and off it for the other reason: a name joins `ALLOWED_OPS`
    // only on the engine reviewer's ACCEPT of its module, and the product
    // verb stays held. This list is what says so in executable form.
    "convert-progress",
    "proof-report",
    // Amendment 12: no session op on the generic route, whatever its verdict.
    "session-plan",
    // The wind-down slice (detach, release, stop, confirm_stop). Also never
    // on the generic route.
    "session-wind-down",
    // `session-departure` is engine-only and stays so. It
    // writes a durable journal row, which is the rule that keeps
    // `backup-state` off the generic route; being a classifier is necessary
    // and not sufficient, and this op is not even that.
    "session-departure",
    "participant-select",
    "http-request",
    // The delivery slice, engine-only. It writes durable rows, which is the
    // rule that keeps a name off the generic route whatever its review says.
    "session-deliver",
    "session-observe",
    // Accepted kernels whose boundary words are their own and provisional.
    // The generic route is the route reviewer's ruling and is not taken
    // here; until then the engine reaches them and nothing else does.
    "resume-plan",
    "failure",
    "capability",
    "handoff",
    // Three accepted units, arms only. Each is engine-only by its own
    // request: the arm now, the generic-route name later and only after the
    // engine reviewer accepts the module. None of them joined `ALLOWED_OPS`.
    "capture-inventory",
    "credential-gate",
    "project-context",
    // The delivery slice is not here either. An engine-only op
    // is still an op; these two are not reachable at all, which is a stronger
    // statement and belongs in its own case rather than in this list.
];

/// The ALLOWED_OPS rule, both sets in one test.
///
/// An op is on the generic route only if its module's review is ACCEPT or its
/// fixed version is placed. Everything else keeps its engine arm and is
/// refused by the route. Listing both sets is the point: a one-sided test
/// passes when an op quietly moves to the side it was not checked on.
#[test]
fn the_two_allowed_ops_sets_are_exactly_as_the_review_decided() {
    let allowed = allowed_op_names();
    let arms = ops_in_route();

    // ---- (0) how many names the generic route carries, counted and not
    // narrated. The two lists are compared for equality below, so one figure
    // is enough; it is here so that a report quoting a length has a case
    // behind it instead of a comment.
    assert_eq!(
        allowed.len(),
        20,
        "the generic route's allow-list changed length: {allowed:?}"
    );
    assert_eq!(
        ROUTE_OPS.len(),
        allowed.len(),
        "ROUTE_OPS and the adapter's allow-list must be the same length"
    );

    // ---- (1) every reviewed name is on the route, and has an arm to be
    // routed to.
    for op in ROUTE_OPS {
        assert!(
            allowed.iter().any(|a| a == op),
            "{op} is ACCEPT (or its fix is placed) and belongs on the route: {allowed:?}"
        );
        assert!(
            arms.iter().any(|a| a == op),
            "{op} must also have the engine arm it is routed to"
        );
    }

    // ---- (2) and nothing else is. This direction was missing,
    // so a name added to `ALLOWED_OPS` reached the generic route with no
    // verdict behind it and this suite stayed green. Measured with
    // `'sync-decide'` added to the allow-list: 13 passed, 0 failed.
    for op in &allowed {
        assert!(
            ROUTE_OPS.contains(&op.as_str()),
            "{op} is on the generic route and is not in ROUTE_OPS: either the \
             reviewer accepted it and this list is stale, or it reached the \
             route without a verdict. Allow-list: {allowed:?}"
        );
        // ---- (3) and every allow-listed name must *be* an op. A name with no
        // arm is a CLI verb the engine answers `unknown_op` for: the route
        // would accept it and then fail, which is worse than refusing it.
        assert!(
            arms.iter().any(|a| a == op),
            "{op} is allow-listed with no route arm behind it"
        );
    }

    // ---- (4) the two sets are disjoint and the engine-only names are real.
    for op in ENGINE_ONLY_OPS {
        assert!(
            arms.iter().any(|a| a == op),
            "{op} must have an engine arm, or its absence from the route is \
             not a refusal but a name that never existed"
        );
        assert!(
            !allowed.iter().any(|a| a == op),
            "{op} is FIX (or a session op) and must be refused by the generic \
             route until its fixed version is staged: {allowed:?}"
        );
    }
}

// ------------------------------------------ the Settlement is rendered

/// `Planned::settlement()` was called by no renderer, and
/// `ReleaseOwnLink` is `NothingToSend` — so a caller that waits on everything
/// except `stop_settled` waits forever. The kernel answers the question; the
/// route simply never asked it.
///
/// The field is on **every** plan variant with no wildcard, because the one
/// thing a caller must never have to do is infer "nothing is coming" from the
/// action name. `release_own_link` and `stop_settled` are both
/// `nothing_to_send`; everything else awaits the service.
#[test]
fn every_rendered_link_plan_says_whether_anything_is_coming() {
    let base = |intent: serde_json::Value| {
        json!({
            "asker": { "task": "t-1", "attempt": "a-1" },
            "approved_host": "host-a",
            "current": { "host": "host-a", "session_id": "sess-1", "generation": 7 },
            "ownership": { "kind": "owned_by", "attempt": { "task": "t-1", "attempt": "a-1" },
                           "identity": { "host": "host-a", "session_id": "sess-1", "generation": 7 } },
            "observations": [
                { "kind": "link_opened",
                  "target": { "host": "host-a", "session_id": "sess-1", "generation": 7 } }
            ],
            "intent": intent
        })
    };
    let target = json!({ "host": "host-a", "session_id": "sess-1", "generation": 7 });

    // A release of a link this attempt owns: the plan is `release_own_link`,
    // and nothing will be sent. This is the exact case the reviewer names.
    let answer = aigentry_runtime::route(
        "session-link",
        &base(json!({ "kind": "close", "target": target })),
    )
    .expect("the route answers");
    assert_eq!(answer["plan"]["action"], json!("release_own_link"));
    assert_eq!(
        answer["plan"]["settlement"],
        json!("nothing_to_send"),
        "a caller waiting for a service answer here would wait forever"
    );

    // And a stop, which does await the service — so the field distinguishes
    // rather than being a constant the renderer could have hardcoded.
    //
    // A stop is used here rather than typing because **the route's intent
    // reader carries three of the kernel's five intents** (`reconnect`,
    // `cancel`, `close`); `type` and `confirm_stop` are answered
    // `intent_kind_unknown`, so `send_input` cannot be reached through this
    // op at all. That gap is reported, not closed here: widening a route's
    // read surface is a separate decision from rendering a field the kernel
    // already answers.
    let stopping = aigentry_runtime::route(
        "session-link",
        &base(json!({ "kind": "cancel",
                      "target": { "host": "host-a", "session_id": "sess-1", "generation": 7 } })),
    )
    .expect("the route answers");
    assert_eq!(stopping["plan"]["action"], json!("request_stop"));
    assert_eq!(stopping["plan"]["settlement"], json!("awaits_service"));
}

// ------------------- all five intents, each with a Settlement
//
// The controller widened the read-only plan op's intent reader to every kernel
// intent. It reserves nothing and performs no IO, so reading a plan for typing
// is safe; the typing gate stays enforced where an action is *named*, which is
// `SessionHost::deliver`/`submit` and the wind-down op — not here.
//
// The narrower reader was reported and not widened unasked: it carried three
// of five, so `send_input` was unreachable and the
// `Settlement` field could not be exercised for it at all.

/// One case per intent, each asserting the rendered `Settlement` — which is
/// the whole point of the widening: a caller must be able to read, for every
/// plan the kernel can make, whether anything is coming back.
#[test]
fn every_kernel_intent_is_readable_through_the_plan_op_with_its_settlement() {
    let target = || json!({ "host": "host-a", "session_id": "sess-1", "generation": 7 });
    let ask = |observations: serde_json::Value, intent: serde_json::Value| {
        aigentry_runtime::route(
            "session-link",
            &json!({
                "asker": { "task": "t-1", "attempt": "a-1" },
                "approved_host": "host-a",
                "current": target(),
                "ownership": { "kind": "owned_by",
                               "attempt": { "task": "t-1", "attempt": "a-1" },
                               "identity": { "host": "host-a", "session_id": "sess-1", "generation": 7 } },
                "observations": observations,
                "intent": intent
            }),
        )
        .expect("the route answers")
    };
    let opened = || json!([{ "kind": "link_opened", "target": target() }]);
    let released = || {
        json!([
            { "kind": "link_opened", "target": target() },
            { "kind": "link_closed", "target": target() }
        ])
    };

    // 1. reconnect, on a released link: a reattach is planned and awaited.
    let answer = ask(
        released(),
        json!({ "kind": "reconnect", "target": target() }),
    );
    assert_eq!(answer["plan"]["action"], json!("reattach_existing"));
    assert_eq!(answer["plan"]["settlement"], json!("awaits_service"));

    // 2. cancel, on a live owned link: the stop is planned and awaited.
    let answer = ask(opened(), json!({ "kind": "cancel", "target": target() }));
    assert_eq!(answer["plan"]["action"], json!("request_stop"));
    assert_eq!(answer["plan"]["settlement"], json!("awaits_service"));

    // 3. close, on a link this attempt owns: nothing is sent at all. This is
    //    the case the review named — a caller waiting on a service answer
    //    here waits forever.
    let answer = ask(opened(), json!({ "kind": "close", "target": target() }));
    assert_eq!(answer["plan"]["action"], json!("release_own_link"));
    assert_eq!(answer["plan"]["settlement"], json!("nothing_to_send"));

    // 4. type, both parts, newly readable. The part is carried
    //    through and the plan awaits the service; reading it reserves nothing
    //    and sends nothing, which is why it is safe to read.
    for part in ["deliver", "submit"] {
        let answer = ask(
            opened(),
            json!({ "kind": "type", "part": part, "target": target() }),
        );
        assert_eq!(answer["plan"]["action"], json!("send_input"), "{part}");
        assert_eq!(answer["plan"]["part"], json!(part));
        assert_eq!(
            answer["plan"]["settlement"],
            json!("awaits_service"),
            "{part}"
        );
    }

    // 5. confirm_stop, with a stop asked for and confirmed. **Newly readable.**
    //    Settled already, so nothing is coming — the other `nothing_to_send`.
    let answer = ask(
        json!([
            { "kind": "link_opened", "target": target() },
            { "kind": "stop_requested", "target": target() },
            { "kind": "stop_confirmed", "target": target() }
        ]),
        json!({ "kind": "confirm_stop", "target": target() }),
    );
    assert_eq!(answer["plan"]["action"], json!("stop_settled"));
    assert_eq!(answer["plan"]["settlement"], json!("nothing_to_send"));
}

// ------------------------- the platform answer, on the platform that gives it

/// The five names routed only where the journal is: on any other target the
/// engine still owns them and cannot serve them, and it must say which of the
/// two it is. Compiled out here on purpose — it is the hosted leg that runs
/// it. Without it the refusal arms could be dropped or misspelled and every
/// case on this machine would stay green.
#[cfg(not(unix))]
#[test]
fn the_unix_only_names_answer_the_platform_word_and_not_unknown_op() {
    for name in [
        "convert-progress",
        "session-departure",
        "session-plan",
        "session-wind-down",
        "participant-select",
        "session-deliver",
        "session-observe",
    ] {
        assert_eq!(
            aigentry_runtime::route(name, &json!({})).err(),
            Some("op_not_available_on_platform"),
            "{name:?} is this engine's own op and is unavailable here: \
             `unknown_op` would read as a typo"
        );
    }
}

/// The source is read as text, so the reader must not depend on which line
/// ending the checkout happens to carry. A checkout that stores CRLF — the
/// default on Windows — holds `\r\n}\r\n` where this reader looked for
/// `\n}\n`, and the route would read as if it had no end at all.
///
/// This case states the rule on either platform: the same source, told apart
/// only by its line endings, yields the same arms.
#[test]
fn the_route_reads_the_same_under_either_line_ending() {
    // The checkout may itself be CRLF, and a second CR on each line is no line
    // ending at all, so both texts are made from an LF one.
    let unix = lib_source().replace("\r\n", "\n");
    assert!(!unix.contains('\r'), "the baseline really is LF");
    let crlf = unix.replace('\n', "\r\n");
    assert!(crlf.contains("\r\n"), "the fixture really is CRLF");
    assert!(!crlf.contains("\r\r\n"), "the fixture has no doubled CR");

    let (body_unix, body_crlf) = (route_body(&unix), route_body(&crlf));
    let from_unix: Vec<&str> = body_unix.lines().map(str::trim).collect();
    let from_crlf: Vec<&str> = body_crlf.lines().map(str::trim).collect();
    assert_eq!(
        from_unix, from_crlf,
        "the route body read differently once the line endings changed"
    );
}
