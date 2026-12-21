//! A05 — the JSON boundary of the project-plan kernel. Every label below is a
//! dummy; nothing is created, written or read from a filesystem.

use aigentry_runtime::project_plan_op::dispatch;
use aigentry_runtime::route;
use serde_json::{json, Value};

fn create() -> Value {
    json!({
        "kind": "create",
        "requester": "attempt-a",
        "root": "root-a",
        "template": [{"label": "AGENTS.md", "digest": "d1"}],
        "observed": "empty"
    })
}

fn ok(payload: Value) -> Value {
    dispatch("project-plan", &payload).expect("answered")
}

fn err(payload: Value) -> &'static str {
    dispatch("project-plan", &payload).expect_err("refused")
}

#[test]
fn a05_op_the_route_reaches_the_kernel_and_answers_its_own_names() {
    let answer = route("project-plan", &create()).expect("routed");
    assert_eq!(answer["section"], "A05");
    assert_eq!(answer["planned"], true);
    assert_eq!(answer["kind"], "create");
    assert_eq!(answer["entries"][0]["label"], "AGENTS.md");
    assert_eq!(answer["entries"][0]["step"], "add");
    assert_eq!(answer["writes"][0], "AGENTS.md");
    assert_eq!(answer["read_only"], false);
}

#[test]
fn a05_op_an_op_it_does_not_own_runs_nothing() {
    assert_eq!(
        dispatch("audit", &create()),
        Err("project-plan/unsupported-op")
    );
    assert_eq!(
        dispatch("project-plan", &json!(null)),
        Err("project-plan/payload-must-be-object")
    );
}

/// **The behavioural case.** A tree nobody listed must not read as an empty
/// tree. A boundary that defaulted the missing listing to `[]` — the obvious
/// collection default — would turn a create over a user's own files into a
/// plan that writes them, and the refusal the kernel exists to give would
/// never be reached.
#[test]
fn a05_op_an_unlisted_tree_is_not_an_empty_tree() {
    let mut payload = create();
    payload.as_object_mut().unwrap().remove("observed");
    let answer = ok(payload);
    assert_eq!(answer["planned"], false);
    assert_eq!(answer["refusal"], "tree_not_observed");
    assert!(answer["writes"].is_null(), "a refusal plans no write");

    // Said explicitly, the same answer.
    let mut payload = create();
    payload["observed"] = json!("not_observed");
    assert_eq!(ok(payload)["refusal"], "tree_not_observed");

    // Observed-empty is a fact and does plan, so the two really are different
    // answers rather than different spellings.
    assert_eq!(ok(create())["planned"], true);

    // An absent manifest is "never managed", not "managed and clean".
    let answer = ok(create());
    assert_eq!(answer["identity"]["managed"], false);
    assert_eq!(answer["identity"]["manifest_tag"], Value::Null);
    assert_eq!(answer["identity"]["manifest_matches_plan"], false);

    // And an unreadable manifest is never clean.
    let mut payload = create();
    payload["manifest"] = json!("unreadable");
    assert_eq!(ok(payload)["refusal"], "manifest_unreadable");
}

/// Nothing is coerced, and every malformed fact is its own named refusal.
#[test]
fn a05_op_malformed_facts_are_named_refusals_and_nothing_is_coerced() {
    let mut payload = create();
    payload["kind"] = json!("CREATE");
    assert_eq!(err(payload), "project-plan/invalid-kind");

    let mut payload = create();
    payload["kind"] = json!(1);
    assert_eq!(err(payload), "project-plan/invalid-kind");

    let mut payload = create();
    payload.as_object_mut().unwrap().remove("root");
    assert_eq!(err(payload), "project-plan/invalid-root");

    let mut payload = create();
    payload["requester"] = json!(["attempt-a"]);
    assert_eq!(err(payload), "project-plan/invalid-requester");

    let mut payload = create();
    payload["template"] = json!(["AGENTS.md"]);
    assert_eq!(err(payload), "project-plan/invalid-template");

    // A digest is what tells `keep` from `conflict`, so it may not be absent.
    let mut payload = create();
    payload["template"][0]
        .as_object_mut()
        .unwrap()
        .remove("digest");
    assert_eq!(err(payload), "project-plan/invalid-template");

    let mut payload = create();
    payload["observed"] = json!(7);
    assert_eq!(err(payload), "project-plan/invalid-observed");

    let mut payload = create();
    payload["observed"] = json!("maybe");
    assert_eq!(err(payload), "project-plan/invalid-observed");

    let mut payload = create();
    payload["manifest"] = json!({"version": "1", "fingerprint": "f", "root": "root-a"});
    assert_eq!(err(payload), "project-plan/invalid-manifest-version");

    let mut payload = create();
    payload["manifest"] = json!("stale");
    assert_eq!(err(payload), "project-plan/invalid-manifest");
}

/// Wave23Review: a duplicate **observed** label collapsed last-wins and hid the
/// user's own file.
///
/// A duplicate in the template always refused; a duplicate in what was observed
/// did not, and the later row won (`project_plan.rs:382`). An observation list
/// naming `AGENTS.md` twice — once with the user's content, once with the
/// template's — planned `keep` for a name that in fact held something else.
/// No tree holds one name twice, so such a list describes no tree and is
/// refused at the boundary; choosing between the rows would be a guess about
/// the user's content.
#[test]
fn a05_op_a_duplicate_observed_label_is_refused() {
    let mut payload = create();
    payload["observed"] = json!([
        {"label": "AGENTS.md", "digest": "the-users-own-file"},
        {"label": "AGENTS.md", "digest": "d1"}
    ]);
    assert_eq!(err(payload), "project-plan/duplicate-observed-entry");

    // Both digests equal is still two rows for one name, and still refused: the
    // objection is to a listing that cannot be a tree, not to a disagreement.
    let mut payload = create();
    payload["observed"] = json!([
        {"label": "AGENTS.md", "digest": "d1"},
        {"label": "AGENTS.md", "digest": "d1"}
    ]);
    assert_eq!(err(payload), "project-plan/duplicate-observed-entry");

    // The template's duplicate refuses as it always did, by its own name.
    let mut payload = create();
    payload["template"] = json!([
        {"label": "AGENTS.md", "digest": "d1"},
        {"label": "AGENTS.md", "digest": "d2"}
    ]);
    assert_eq!(ok(payload)["refusal"], "duplicate_template_entry");

    // And one row per name is unaffected.
    let mut payload = create();
    payload["observed"] = json!([
        {"label": "AGENTS.md", "digest": "other"},
        {"label": "README.md", "digest": "r1"}
    ]);
    assert_eq!(ok(payload)["entries"][0]["step"], "conflict");
}

/// The kernel refuses it too, for callers that never pass through JSON: the
/// boundary's check is the first line, not the only one.
#[test]
fn a05_op_the_kernel_itself_refuses_a_duplicate_observation() {
    use aigentry_runtime::project_plan::{
        plan, CreatorClaims, Entry, Manifest, Observation, PlanRequest, Refusal, RequestKind,
    };
    let entry = |label: &str, digest: &str| Entry {
        label: label.to_string(),
        digest: digest.to_string(),
    };
    let request = PlanRequest {
        kind: RequestKind::Create,
        requester: "attempt-a".to_string(),
        root: "root-a".to_string(),
        template: vec![entry("AGENTS.md", "d1")],
        observed: Observation::observed(vec![
            entry("AGENTS.md", "the-users-own-file"),
            entry("AGENTS.md", "d1"),
        ]),
        manifest: Manifest::Absent,
    };
    let mut claims = CreatorClaims::new();
    assert_eq!(
        plan(&request, &mut claims),
        Err(Refusal::DuplicateObservedEntry)
    );
}

/// A managed name holding different content is a conflict, never a write, and
/// its content is not described.
#[test]
fn a05_op_a_differing_managed_entry_is_a_conflict_not_a_write() {
    let mut payload = create();
    payload["observed"] = json!([{"label": "AGENTS.md", "digest": "other"}]);
    let answer = ok(payload);
    assert_eq!(answer["entries"][0]["step"], "conflict");
    assert_eq!(answer["conflicts"][0], "AGENTS.md");
    assert_eq!(answer["writes"].as_array().unwrap().len(), 0);
    assert_eq!(answer["read_only"], true);

    // The same content is kept, and nothing is written for it either.
    let mut payload = create();
    payload["observed"] = json!([{"label": "AGENTS.md", "digest": "d1"}]);
    let answer = ok(payload);
    assert_eq!(answer["entries"][0]["step"], "keep");
    assert_eq!(answer["writes"].as_array().unwrap().len(), 0);
}

/// The root, the requester and the template digests are not echoed back — and
/// that includes the plan fingerprint, which is a concatenation of the
/// digests: `plan_tag` is its sha256 instead.
#[test]
fn a05_op_no_caller_identity_or_digest_is_echoed() {
    let mut payload = create();
    payload["root"] = json!("root-private-7");
    payload["requester"] = json!("attempt-private-9");
    payload["template"] = json!([{"label": "AGENTS.md", "digest": "digest-private-3"}]);
    payload["observed"] = json!("empty");
    let rendered = ok(payload).to_string();
    for secret in ["root-private-7", "attempt-private-9", "digest-private-3"] {
        assert!(!rendered.contains(secret), "{secret} reached {rendered}");
    }
    // The tag is still an identity: the same plan tags the same, a changed
    // digest tags differently.
    let tag = |digest: &str| {
        let mut payload = create();
        payload["template"] = json!([{"label": "AGENTS.md", "digest": digest}]);
        ok(payload)["identity"]["plan_tag"].clone()
    };
    assert_eq!(tag("d1"), tag("d1"));
    assert_ne!(tag("d1"), tag("d2"));
}

/// A discover never plans a write, whatever the tree holds.
#[test]
fn a05_op_a_discover_is_read_only() {
    let mut payload = create();
    payload["kind"] = json!("discover");
    let answer = ok(payload);
    assert_eq!(answer["kind"], "discover");
    assert_eq!(answer["writes"].as_array().unwrap().len(), 0);
    assert_eq!(answer["read_only"], true);
}
