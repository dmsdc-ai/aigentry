//! The engine's operation set, pinned — and the CLI route's allow-list, which
//! is a narrower thing and must stay narrower.
//!
//! Part 4 of the Host7 cut. Four module declarations and one route arm were
//! added to `lib.rs` from staged proposals; the op table is the one place where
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
    "snapshot",
    "receipt",
    "audit",
    "ready",
    "events-query",
    "handoff-next",
    "precheck",
    // Host11: G8's sync-state kernel from `../in/g8`, added exactly as
    // `g8-lib.patch` proposes — the module line and one arm, in the position the
    // patch puts it. Old expectation: the list went straight from "precheck" to
    // "cli-route" and there was no `sync-decide` op. One name, one call, no
    // translation of the kernel's answer here.
    "sync-decide",
    // Host9: B02's route decision kernel from `../in/b2`. The arm passes the
    // words and the terminal flag to `cli_route::route` and renders its
    // decision field for field; it decides nothing, and nothing is switched
    // over — the hub's router still decides real invocations.
    "cli-route",
    // Host8: added with the records module from `../in/c2` exactly as
    // `c2-lib.patch` proposes, in the position the patch puts it. The kernel is
    // under static review, and a revision would replace `records.rs` only, so
    // the arm stays minimal — one name, one call, no translation of its answer
    // here.
    "record-decide",
    // Host10: C06's session-link kernel from `../in/c6b`, reachable read-only.
    // Old expectation: the list ended at "session-check" with no session-link
    // op at all — the module was not even declared. The arm observes and, when
    // an intent is stated, asks the kernel what that intent would plan; it
    // contacts no session backend and stops or reconnects nothing.
    "session-link",
    "backup-state",
    "provider-result",
    "session-check",
    // Host12: G7's downgrade-plan kernel from `../in/g7`, added exactly as
    // `g7-lib.patch` proposes and in the position the patch puts it — after
    // `session-check`, last before the unknown arm. Old expectation: the list
    // ended at `"session-check"` and there was no `downgrade-decide` op.
    "downgrade-decide",
];

fn lib_source() -> String {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs");
    std::fs::read_to_string(path).expect("lib.rs is readable")
}

/// The string literals the `route` match arms dispatch on, read from the source
/// rather than from behaviour: a *new* op is invisible to any probe that only
/// asks about the ops it already knows.
fn ops_in_route() -> Vec<String> {
    let src = lib_source();
    let body = src
        .split_once("pub fn route(")
        .expect("route exists")
        .1
        .split_once("\n}\n")
        .expect("route ends")
        .0;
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
        for piece in head.split('|') {
            let piece = piece.trim();
            if let Some(name) = piece.strip_prefix('"').and_then(|p| p.strip_suffix('"')) {
                ops.push(name.to_string());
            }
        }
    }
    ops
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
        "isolation",
        "project-plan",
        "status-checks",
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

/// The three modules added as declarations only (`isolation`, `project_plan`,
/// `status_checks`) gained **no** op. Their proposals asked for `pub mod` and
/// nothing else, and a module that is compiled is not a route.
#[test]
fn the_declaration_only_modules_gained_no_operation() {
    let found = ops_in_route();
    for absent in ["isolation", "project-plan", "project_plan", "status-checks"] {
        assert!(
            !found.iter().any(|op| op == absent),
            "{absent} is a module, not an op"
        );
    }
    assert!(
        found.iter().any(|op| op == "backup-state"),
        "backup is the one proposal that did ask for a route arm"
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
        ownership: Ownership::OwnedBy(asker),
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
            "ownership": { "kind": "owned_by", "attempt": { "task": "t-1", "attempt": "a-1" } },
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

// ------------------------------------------- cli-route's debug-named fields

/// Wave12Review (d): the `cli-route` arm renders two fields by formatting the
/// kernel's `Debug` output — `runs` and `usage.refusal`. That makes a *debug*
/// rendering a wire contract, where a `#[derive(Debug)]` name change, which no
/// compiler would complain about, silently changes the answer.
///
/// Until the kernel owner adds explicit names, these are the strings. Every
/// variant of both enums is listed, so a rename or a new variant fails here
/// rather than passing quietly. **This pins the current behaviour; it does not
/// endorse it** — the request is to give these two fields real names.
#[test]
fn the_cli_route_debug_rendered_names_are_pinned_for_every_variant() {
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
            format!("{value:?}").to_lowercase(),
            pinned,
            "the `runs` field is this debug name, lower-cased"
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
            format!("{value:?}"),
            pinned,
            "the `usage.refusal` field is this debug name, verbatim"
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
/// variant explicitly since Host10, and `grep '{:?}'` over `lib.rs` now finds
/// nothing at all. So a *rename* in the kernel cannot pass silently here: the
/// match has no default arm, and a renamed or added variant fails to compile.
///
/// What is still wrong is whose words these are: `"unlinked"`, `"linked"`,
/// `"detached"`, `"ended"` were chosen by the entry, for a vocabulary it does
/// not own, so the kernel cannot change its own answer without the entry
/// agreeing, and cannot tell from its own source what callers see. The names
/// request is filed (`out/host12-session-link-names-request.md`) and these are
/// pinned meanwhile, one case per variant, reading through the route.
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
                               "attempt": { "task": "t-1", "attempt": "a-1" } },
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
