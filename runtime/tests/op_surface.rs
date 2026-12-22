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
    // **JoinLib21 — U18 (`u18ctx`), engine-only.** Its request offers "after
    // `memory-query`, or after `context`"; U17's op is not in this tree
    // (below), so it goes after `context`.
    "project-context",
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
    // **JoinLib21 — U9 (`u9u10b`), engine-only**, between `"session-check"`
    // and `"downgrade-decide"` where its request puts it.
    "credential-gate",
    // Host12: G7's downgrade-plan kernel from `../in/g7`, added exactly as
    // `g7-lib.patch` proposes and in the position the patch puts it — after
    // `session-check`, last before the unknown arm. Old expectation: the list
    // ended at `"session-check"` and there was no `downgrade-decide` op.
    "downgrade-decide",
    // U2 (`../in/gapd1/U2-convert-progress.md`): the conversion progress
    // record, added exactly as its request names it and in the position that
    // request puts it — immediately after `downgrade-decide`. Old expectation:
    // the list went straight on and `convert-progress` was no op at all. The
    // arm is engine-only on purpose: **the op writes to disk**, so it is not on
    // the generic CLI route's allow-list.
    "convert-progress",
    // JoinLib15: Wave29's **eight** boundary ops, each added exactly as its
    // `<unit>-lib.patch` names it, in alphabetical order after
    // `downgrade-decide` and before the unknown arm. Old expectation: the list
    // ended at `"downgrade-decide"` and none of these eight was an op at all —
    // `route` answered `unknown_op` for every one of them
    // (`joinlib15-logs/800-red-route-p4j3.log`, measured on sealed p4j3).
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
    // U13 proof-report: the first-use proof report, read-only and storing
    // nothing of its own. **Not on the generic CLI route** — a name joins that
    // list only on the engine reviewer's ACCEPT, and the product verb is held.
    "proof-report",
    "setup-flow",
    "status-checks",
    // **JoinLib22 — three arms.** `integrity-check` and `usage-aggregate` are
    // pure classifiers over caller-supplied facts and join the generic route
    // below; `session-departure` writes a durable journal row and never can.
    "integrity-check",
    "usage-aggregate",
    "session-departure",
    // **JoinLib21 — U1 (`u1cap2`), engine-only.** Beside `"status-checks"`, as
    // the unit's request line says and as the route order demands: appended at
    // the end this list fails with `the op table changed`.
    "capture-inventory",
    // **JoinLib16 adds four arms**, and the surface each one gained is named
    // here because the assertion message demands it:
    //
    // - `root-resolve` (`../in/roots_op`) — reviewer ACCEPT, so it is also on
    //   the generic CLI route.
    // - `schedule-decide` (`../in/ownership_op`) — reviewer FIX. Engine arm
    //   only; the route refuses it.
    // - `resume-decide` (`../in/reconcile_op`) — reviewer FIX on the ladder.
    //   Engine arm only; the route refuses it.
    // - `session-plan` (my SessionOps1 slice) — never on the generic route, by
    //   amendment 12. The arm is how the dedicated adapter will reach it.
    //
    // Each is written exactly as its own `<unit>-lib.patch` proposes.
    "root-resolve",
    "schedule-decide",
    "resume-decide",
    "session-plan",
    // JoinLib16 Part B: the wind-down slice (detach, release, stop,
    // confirm_stop). Also never on the generic route — amendment 12.
    "session-wind-down",
    // **JoinLib20: `session-deliver` and `session-observe` are gone from this
    // list, because they are gone from the route.** Not "not allow-listed" —
    // not arms at all, until the slice is re-cut. The case that says so is
    // `the_delivery_slice_is_not_reachable_under_either_of_its_names`.
];

/// The arm count itself, pinned separately from the names. A second name added
/// to an existing arm would leave the name list looking longer while the arm
/// count stayed put; pinning both says which of the two changed.
/// JoinLib16: 25 → 30 — four arms in Part A, plus `session-wind-down` in B.
/// JoinLib17: 30 → 32 — `session-deliver` and `session-observe`.
/// JoinLib19: 32 → 34 — `convert-progress` (U2) and `proof-report` (U13).
/// **Both requests independently asked for 31**, each counting one arm against
/// joinlib16's 30; merged they are two arms on 32. Neither request is wrong and
/// neither number could be taken literally, which is the same arithmetic the
/// eight merged patches needed in JoinLib17.
/// JoinLib22: 35 → 38 — `integrity-check`, `usage-aggregate` and
/// `session-departure`, one arm each.
/// JoinLib21: 32 → 35 — three accepted units, one arm each: `capture-inventory`
/// (U1), `credential-gate` (U9) and `project-context` (U18). Each unit's own
/// request named a number against its own base (31, 31, 32); merged they are
/// three arms on 32, the same arithmetic the eight merged patches needed in
/// JoinLib17.
/// JoinLib20: 34 → 32 — **two arms removed**, `session-deliver` and
/// `session-observe`, withdrawn until the deliver slice is re-cut. The only
/// count in this file that goes down, and this is why.
const PINNED_ARM_COUNT: usize = 38;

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

/// The number of named match arms in `route`, counted the same way — one per
/// source line that dispatches on at least one string literal. The `_` arm is
/// not counted: it names no op.
fn arms_in_route() -> usize {
    let src = lib_source();
    let body = src
        .split_once("pub fn route(")
        .expect("route exists")
        .1
        .split_once("\n}\n")
        .expect("route ends")
        .0;
    body.lines()
        .map(str::trim)
        .filter(|line| !line.starts_with("//"))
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
        // JoinLib15: `isolation`, `project-plan` and `status-checks` used to sit
        // in this list — they were modules with no arm. Wave29 gave all three an
        // arm, so they moved up into PINNED_OPS and their *underscore* spellings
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

/// **JoinLib20: the delivery slice leaves the reachable surface.**
///
/// Wave29b holds four findings against `session_deliver_op.rs` — F8 (a
/// delivery into a session no receipt names), F9 (a row completed from a
/// caller-stated field), F10 (no amendment-7 arm, so `identity_differs`
/// records unresolved and then refuses every later attempt) and F11 — and
/// Wave30b records that the module is byte-identical to joinlib17, so those
/// findings rode along unchanged while the two arms stayed routed. Until the
/// slice is re-cut, **neither name is reachable at all**: not on the generic
/// route, not through an engine-only arm. `unknown_op` is the whole answer.
///
/// This is deliberately *not* in the stranger list above: those names were
/// never arms. These two were, and this case is what says they stopped being
/// arms by decision rather than by drift.
#[test]
fn the_delivery_slice_is_not_reachable_under_either_of_its_names() {
    for withdrawn in ["session-deliver", "session-observe"] {
        assert_eq!(
            aigentry_runtime::route(withdrawn, &json!({})).err(),
            Some("unknown_op"),
            "{withdrawn:?} is withdrawn until the deliver slice is re-cut \
             (Wave29b F8/F9/F10) and must answer unknown_op"
        );
    }
}

/// **Superseded, deliberately, and recorded rather than deleted.** Until p4j3
/// this test said that `isolation`, `project_plan` and `status_checks` were
/// declarations only and gained **no** op — their proposals had asked for
/// `pub mod` and nothing else. Wave29's eight `<unit>-lib.patch` files ask for
/// an arm each, including those three, so that statement is now false by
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

/// **Addendum 4 (Host16): session ops do not belong on the generic route.**
///
/// A session op acts on a live session through a viewer, and the generic
/// runtime route has no viewer and no way to acquire one; a `session-*` name
/// on this allow-list would advertise a verb the route cannot honour. The
/// dedicated adapter asked for in `host16-session-adapter-request.md` is the
/// only entry those ops get.
///
/// This pin is the whole family, not one name. **JoinLib16 is the join where
/// it bites**: `session-plan` now has an engine arm in this tree, and this is
/// what keeps it off the route (amendment 12).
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
/// **Wave17Review Fix 1.** This used to assert `format!("{value:?}")` — the
/// kernel's `Debug` — while b2c gave both enums real `name()` methods and
/// `lib.rs` renders *those* (`:199`, `:237`). The pin therefore guarded the one
/// side the route does not use, and the old claim that it "is unchanged and
/// still passes" was true and proved nothing about the wire. It now asserts
/// `name()`, the very string the route emits.
///
/// **Measured, not assumed** (`host14b-logs/830-`, `831-`). Renaming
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
/// Wave26b F1: this list used to hold only the reviewed *decision* ops, and the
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
    // Only because f6c and f6op2 — the fixed cut — are placed in this join.
    // f6d is placed in JoinLib18 and is ACCEPT.
    "init-diagnosis",
    // **Wave26b Group 2: four of the five re-cut ops are ACCEPT and join the
    // route here**, each on its own verdict and no other: a5op2
    // (`project_plan_op.rs:141` + `project_plan.rs:357`), a7op2
    // (`status_checks_op.rs:107-112`), f2op2 (`setup_flow.rs:820`), f3op3
    // (`consent_plan_op.rs:115` + `consent_plan.rs:266`). The fifth, f4op2, is
    // ACCEPT_WITH_FIXES and stays below until f4op3 lands.
    "project-plan",
    "status-checks",
    "setup-flow",
    "consent-plan",
    // **JoinLib20: the fifth re-cut op joins, and only now.** Wave29b closes
    // the `install-steps` finding in both halves — `read_steps:258-261` errors
    // on an absent *and* an empty list, and `judge_run:673` refuses a
    // zero-step run with `NoStepsStated` and `local_usable: false` — and
    // Wave30b confirms plat2 carries that fix (`install_steps_op.rs:271-272`,
    // `install_steps.rs:686`), adding only `Child::Terminated` to the kernel.
    // plat2 is the cut that lands, so the name moves with it; nothing else
    // joined the route in this cut.
    "install-steps",
    // **JoinLib22.** Both are pure classifiers over facts the caller supplies,
    // with no `fs`, `env`, `Command` or clock in either module, so neither can
    // make anything happen by being reachable. `integrity-check` joins only
    // now that the per-target-kind scope table is in the tree: without it an
    // unread kind permitted everything, and that was the condition on its
    // name. The allow-list is 19 names with these two.
    "integrity-check",
    "usage-aggregate",
];

/// Engine arm only, refused by the generic route: the reviewer's verdict is
/// FIX and no fixed version is staged. Each name here really is an op, which
/// is what makes its absence from the allow-list a refusal rather than a name
/// that never existed.
const ENGINE_ONLY_OPS: &[&str] = &[
    // The two decision ops of this join whose verdict is FIX.
    "schedule-decide",
    "resume-decide",
    // **One of the five re-cut ops is left.** JoinLib17 kept all five here,
    // because placing a fix is not the same as having it accepted. Wave26b
    // accepted four, and those four moved up to `ROUTE_OPS` — each on its own
    // verdict. **f4op2 stays**: ACCEPT_WITH_FIXES, not yet. Its
    // `touches_service` half is closed, but the same boundary still reads an
    // absent `steps` as an empty list and answers a successful, locally usable
    // install with no steps (`read_steps:253`, `judge_run:722-736`) — the
    // defect f3op3 closed next door. **JoinLib20: it moved.** f4op3 is
    // accepted and plat2 carries the fix, so `install-steps` is in `ROUTE_OPS`
    // above and is no longer engine-only.
    // **JoinLib19: two accepted gap units, engine arms only.** `convert-progress`
    // (U2) writes records to disk, so it is off the route by the same rule that
    // keeps `backup-state` off it, not merely pending a verdict.
    // `proof-report` (U13) is read-only and off it for the other reason: a name
    // joins `ALLOWED_OPS` only on the engine reviewer's ACCEPT of its module,
    // and the product verb stays held. **Nothing new joined the route in this
    // cut**, and this list is what says so in executable form.
    "convert-progress",
    "proof-report",
    // Amendment 12: no session op on the generic route, whatever its verdict.
    "session-plan",
    // JoinLib16 Part B: the wind-down slice (detach, release, stop,
    // confirm_stop). Also never on the generic route — amendment 12.
    "session-wind-down",
    // **JoinLib22: `session-departure` is engine-only and stays so.** It
    // writes a durable journal row, which is the rule that keeps
    // `backup-state` off the generic route; being a classifier is necessary
    // and not sufficient, and this op is not even that.
    "session-departure",
    // **JoinLib21: three accepted units, arms only.** Each is engine-only by
    // its own request: U1 asks for the route arm now and the generic-route
    // name later, after the engine reviewer accepts the module, and U9 and U18
    // say the same in their own words. Nothing joined `ALLOWED_OPS` here.
    "capture-inventory",
    "credential-gate",
    "project-context",
    // **JoinLib20: the delivery slice is not here either.** An engine-only op
    // is still an op; these two are not reachable at all, which is a stronger
    // statement and belongs in its own case rather than in this list.
];

/// **The ALLOWED_OPS rule for this join, both sets in one test.**
///
/// An op is on the generic route only if its module's review is ACCEPT or its
/// fixed version is placed. Everything else keeps its engine arm and is
/// refused by the route. Listing both sets is the point: a one-sided test
/// passes when an op quietly moves to the side it was not checked on.
#[test]
fn the_two_allowed_ops_sets_are_exactly_as_the_review_decided() {
    let allowed = allowed_op_names();
    let arms = ops_in_route();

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

    // ---- (2) **and nothing else is.** Wave26b F1: this direction was missing,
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

// -------------------------------- JoinLib16 (a): the Settlement is rendered

/// **Wave24Review:** `Planned::settlement()` is called by no renderer, and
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

// ------------------- JoinLib17 (1): all five intents, each with a Settlement
//
// The controller widened the read-only plan op's intent reader to every kernel
// intent. It reserves nothing and performs no IO, so reading a plan for typing
// is safe; the typing gate stays enforced where an action is *named*, which is
// `SessionHost::deliver`/`submit` (Host16 (c)) and the wind-down op — not here.
//
// JoinLib16 reported this as a finding and declined to widen it unasked: the
// reader carried three of five, so `send_input` was unreachable and the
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
    //    the case Wave24Review named — a caller waiting on a service answer
    //    here waits forever.
    let answer = ask(opened(), json!({ "kind": "close", "target": target() }));
    assert_eq!(answer["plan"]["action"], json!("release_own_link"));
    assert_eq!(answer["plan"]["settlement"], json!("nothing_to_send"));

    // 4. type, both parts. **Newly readable in this cut.** The part is carried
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
