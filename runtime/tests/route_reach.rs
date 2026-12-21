//! Wave29 boundary ops — does a user command reach each kernel through `route`?
//!
//! **Classified as a missing feature, not a behavioural Red.** On p4j3 these
//! eight ops do not exist at all: the route has no arm, so it answers
//! `unknown_op`. That is the absence of a feature, not wrong behaviour in one.
//! Every payload below is copied from the unit's own test.

use aigentry_runtime::route;
use serde_json::{json, Value};

fn cases() -> Vec<(&'static str, Value)> {
    vec![
        (
            "project-plan",
            json!({
                "kind": "create", "requester": "attempt-a", "root": "root-a",
                "template": [{"label": "AGENTS.md", "digest": "d1"}], "observed": "empty"
            }),
        ),
        (
            // **Re-cut for a7op2.** Every check now states
            // `needs_external_download`: without it the op used to report the
            // reassuring `locally_installed` from a fact nobody stated, so the
            // field is required and there is no default either way.
            "status-checks",
            json!({
                "budget_ms": 5000,
                "checks": [{"id": "terminal", "requirement": "required",
                            "target": "installed_artifact",
                            "needs_external_download": false}],
                "observations": [{"id": "terminal", "outcome": "present", "elapsed_ms": 10, "outbound": "none"}]
            }),
        ),
        (
            "setup-flow",
            json!({
                "purposes": ["local_work"], "project": "proj-a",
                "allowed_tools": ["service-runner", "network-client"],
                "existing": {"writer": "free", "files": [], "service_running": "no"}
            }),
        ),
        (
            // **Re-cut for f3op3.** The op reads a `steps` list now; a bare
            // step object is no plan at all, and an absent or empty list is
            // refused by name rather than answering `all_may_proceed: true`,
            // which was the most permissive sentence it could say.
            "consent-plan",
            json!({
                "steps": [{
                    "step": "install-terminal",
                    "requires": {"name": "aterm", "version": "1.2.0"}, "shown": "shown",
                    "answered": {"reply": "approved", "about": {"name": "aterm", "version": "1.2.0"}}
                }]
            }),
        ),
        (
            // **Re-cut for f4op2.** Every step now states `touches_service`:
            // leaving it out used to reach "proceed" for a step that awaits an
            // agreement it never asked for, which is the harm the field exists
            // to prevent.
            "install-steps",
            json!({
                "installed": {"version": "1.2.0"}, "concurrent": "none_in_progress",
                "steps": [{"id": "copy-runtime", "necessity": "required", "fingerprint": "changed",
                           "prior": "never_completed", "child": {"exited": 0},
                           "artefact": "present", "touches_service": false}]
            }),
        ),
        (
            // **Re-cut for f6c/f6op2**, which supersede f6b/f6op. The probe
            // used to pass `chain_complete` and an ancestor with no
            // `component`; the re-cut names the component of every ancestor
            // and states the root's components instead of a bare "complete"
            // flag. The op is reachable either way — the old probe failed
            // `init-diagnosis/invalid-component`, which is the new unit
            // refusing a payload in the old language, not the route failing to
            // carry it.
            "init-diagnosis",
            json!({
                "ancestors": [{"label": "home", "component": 0, "kind": "directory",
                               "owner": "own", "other_writable": false}],
                "root_components": ["home"],
                "private_root": {"label": "home/.aigentry", "kind": "directory", "owner": "own",
                                 "other_writable": false, "mode_0700": true},
                "same_target_as_checked": true
            }),
        ),
        (
            "candidate-verdict",
            json!({
                "candidate": "1.2.3", "required": ["ci", "signature"],
                "rows": [{"check": "ci", "outcome": "passed", "ran_on": "1.2.3"},
                         {"check": "signature", "outcome": "passed", "ran_on": "1.2.3"}]
            }),
        ),
        (
            "isolation",
            json!({
                "test_id": "t-1", "platform": {"os": "darwin", "cpu": "arm64"}, "surface": "cli",
                "separation": {"home": "os_sandbox", "prefix": "os_sandbox", "cache": "os_sandbox",
                               "binary": "os_sandbox", "ports": "os_sandbox"},
                "ports": {"requested": [4100], "occupied": [], "permitted": [4000, 4200],
                          "separation": "os_sandbox"},
                "exposure": {"real_mounts": "clear", "credentials": "clear",
                             "auto_login": "clear", "publish_path": "clear"},
                "services": [], "claims": [], "children": {"owned": [], "foreign": []}
            }),
        ),
    ]
}

/// Each of the eight ops must be reachable through `route` and answer its own
/// kernel, not `unknown_op`.
#[test]
fn every_wave29_boundary_op_is_reachable_through_the_route() {
    let mut unreached = Vec::new();
    for (op, payload) in cases() {
        match route(op, &payload) {
            Ok(answer) => assert!(
                answer.is_object() || answer.is_array(),
                "{op} answered something that is not a kernel answer: {answer}"
            ),
            Err(e) => unreached.push(format!("{op} -> {e:?}")),
        }
    }
    assert!(
        unreached.is_empty(),
        "these ops are not reachable from a user command: {unreached:#?}"
    );
}
