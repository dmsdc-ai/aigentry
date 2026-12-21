//! F03 — the JSON boundary of the consent kernel. Every requirement, version
//! and step below is a dummy; nothing is installed and nobody is asked.

use aigentry_runtime::consent_plan_op::dispatch;
use aigentry_runtime::route;
use serde_json::{json, Value};

fn approved_step() -> Value {
    json!({
        "step": "install-terminal",
        "requires": {"name": "aterm", "version": "1.2.0"},
        "shown": "shown",
        "answered": {"reply": "approved", "about": {"name": "aterm", "version": "1.2.0"}}
    })
}

fn one(step: Value) -> Value {
    json!({ "steps": [step] })
}

/// Wave23Review: `{}` answered `all_may_proceed: true`
/// (`consent_plan.rs:251-255`). An empty plan is no answer — nobody was asked
/// about anything, and "everything may proceed" is the most permissive sentence
/// this op can say. `all` over an empty collection is `true` by convention,
/// which is a fact about `all`, not about consent.
#[test]
fn f03_op_an_empty_plan_is_not_permission() {
    // Absent, null and an empty list are the same thing: no question.
    assert_eq!(err(json!({})), "consent-plan/empty-plan");
    assert_eq!(err(json!({"steps": null})), "consent-plan/empty-plan");
    assert_eq!(err(json!({"steps": []})), "consent-plan/empty-plan");

    // The kernel says it too, for callers that never pass through JSON: an
    // empty plan does not permit, while "nothing is blocked" stays true of it —
    // the two questions are different and are asked separately.
    use aigentry_runtime::consent_plan::{plan, StepFacts};
    let empty = plan(&[] as &[StepFacts]);
    assert!(empty.is_empty());
    assert!(!empty.all_may_proceed(), "an empty plan does not permit");
    assert_eq!(empty.blocked_steps(), Vec::<String>::new());

    // And one approved step still proceeds, so the guard did not swallow the
    // ordinary answer.
    let answer = ok(one(approved_step()));
    assert_eq!(answer["all_may_proceed"], true);
}

fn ok(payload: Value) -> Value {
    dispatch("consent-plan", &payload).expect("answered")
}

fn err(payload: Value) -> &'static str {
    dispatch("consent-plan", &payload).expect_err("refused")
}

#[test]
fn f03_op_the_route_reaches_the_kernel_and_answers_its_own_names() {
    let answer = route("consent-plan", &one(approved_step())).expect("routed");
    assert_eq!(answer["section"], "F03");
    assert_eq!(answer["steps"][0]["step"], "install-terminal");
    assert_eq!(answer["steps"][0]["verdict"], "may_proceed");
    assert_eq!(answer["steps"][0]["may_proceed"], true);
    assert_eq!(answer["requirements"][0]["name"], "aterm");
    assert_eq!(answer["requirements"][0]["version"], "1.2.0");
    assert_eq!(answer["blocked_steps"].as_array().unwrap().len(), 0);
    assert_eq!(answer["all_may_proceed"], true);
}

#[test]
fn f03_op_an_op_it_does_not_own_runs_nothing() {
    assert_eq!(
        dispatch("audit", &one(approved_step())),
        Err("consent-plan/unsupported-op")
    );
    assert_eq!(
        dispatch("consent-plan", &json!(7)),
        Err("consent-plan/payload-must-be-object")
    );
}

/// **The behavioural case.** A step that says nothing about whether the
/// requirement was shown, or whether anybody was asked, must be undetermined —
/// not permitted and not even refused. A boundary that defaulted the missing
/// facts to "shown" and "approved", or that simply left them out of a struct
/// built with `..Default::default()` on the permissive side, would let silence
/// install something.
#[test]
fn f03_op_a_missing_fact_is_not_observed_never_consent() {
    let mut step = approved_step();
    step.as_object_mut().unwrap().remove("shown");
    let answer = ok(one(step));
    assert_eq!(answer["steps"][0]["verdict"], "undetermined");
    assert_eq!(answer["steps"][0]["unobserved"], "presentation");
    assert_eq!(answer["steps"][0]["may_proceed"], false);
    assert_eq!(answer["all_may_proceed"], false);
    assert_eq!(answer["blocked_steps"][0], "install-terminal");

    let mut step = approved_step();
    step.as_object_mut().unwrap().remove("answered");
    let answer = ok(one(step));
    assert_eq!(answer["steps"][0]["verdict"], "undetermined");
    assert_eq!(answer["steps"][0]["unobserved"], "answer");

    // And "nobody looked" is not "nobody asked": the two are different
    // answers, and only one of them is an observation.
    let mut step = approved_step();
    step["answered"] = json!("nobody_asked");
    let answer = ok(one(step));
    assert_eq!(answer["steps"][0]["verdict"], "must_ask");
    assert_eq!(answer["steps"][0]["ask_reason"], "nobody_asked");

    // No steps at all is no question, so it gets no answer.
    //
    // **Changed expectation (f3op2: `ok(json!({}))` with two empty arrays).**
    // That check looked at `steps` and `requirements` and never at
    // `all_may_proceed`, which was `true` — which is how the hole survived a
    // case whose comment said "not a permitted plan either". See
    // `f03_op_an_empty_plan_is_not_permission`.
    assert_eq!(err(json!({})), "consent-plan/empty-plan");
}

/// Nothing is coerced, and every malformed fact is its own named refusal.
#[test]
fn f03_op_malformed_facts_are_named_refusals_and_nothing_is_coerced() {
    let mut step = approved_step();
    step["shown"] = json!(true);
    assert_eq!(err(one(step)), "consent-plan/invalid-shown");

    let mut step = approved_step();
    step["shown"] = json!("yes");
    assert_eq!(err(one(step)), "consent-plan/invalid-shown");

    let mut step = approved_step();
    step["answered"] = json!(true);
    assert_eq!(err(one(step)), "consent-plan/invalid-answered");

    let mut step = approved_step();
    step["answered"] = json!("approved");
    assert_eq!(err(one(step)), "consent-plan/invalid-answered");

    let mut step = approved_step();
    step["answered"]["reply"] = json!("yes");
    assert_eq!(err(one(step)), "consent-plan/invalid-reply");

    let mut step = approved_step();
    step["answered"].as_object_mut().unwrap().remove("about");
    assert_eq!(err(one(step)), "consent-plan/invalid-requirement");

    // A versionless requirement would be approved by an answer about any
    // version, so it is refused rather than defaulted.
    let mut step = approved_step();
    step["requires"].as_object_mut().unwrap().remove("version");
    assert_eq!(err(one(step)), "consent-plan/invalid-requirement");

    let mut step = approved_step();
    step["requires"]["name"] = json!("");
    assert_eq!(err(one(step)), "consent-plan/invalid-requirement");

    let mut step = approved_step();
    step.as_object_mut().unwrap().remove("step");
    assert_eq!(err(one(step)), "consent-plan/invalid-step");

    assert_eq!(
        err(json!({"steps": "install-terminal"})),
        "consent-plan/invalid-steps"
    );
    assert_eq!(
        err(json!({"steps": ["install-terminal"]})),
        "consent-plan/invalid-step-row"
    );
}

/// An approval given for another version is not an approval for this one, and
/// the boundary does not reconcile the two.
#[test]
fn f03_op_an_answer_for_another_version_is_not_consent_here() {
    let mut step = approved_step();
    step["answered"]["about"]["version"] = json!("1.3.0");
    let answer = ok(one(step));
    assert_eq!(answer["steps"][0]["verdict"], "must_ask");
    assert_eq!(answer["steps"][0]["ask_reason"], "another_version");

    let mut step = approved_step();
    step["answered"]["about"]["name"] = json!("other-tool");
    let answer = ok(one(step));
    assert_eq!(answer["steps"][0]["ask_reason"], "another_requirement");

    // A refusal is reported as itself, never as "ask again".
    let mut step = approved_step();
    step["answered"]["reply"] = json!("refused");
    let answer = ok(one(step));
    assert_eq!(answer["steps"][0]["verdict"], "refused");
    assert_eq!(answer["steps"][0]["may_proceed"], false);

    // A cancelled question is an ask, not a refusal (F03-R).
    let mut step = approved_step();
    step["answered"]["reply"] = json!("cancelled");
    let answer = ok(one(step));
    assert_eq!(answer["steps"][0]["verdict"], "must_ask");
    assert_eq!(answer["steps"][0]["ask_reason"], "cancelled");
}

/// Across a plan the strictest statement about a requirement wins, and the
/// boundary reports both views.
#[test]
fn f03_op_a_requirement_blocked_in_one_step_blocks_the_other() {
    let mut blocked = approved_step();
    blocked["step"] = json!("start-terminal");
    blocked["answered"] = json!("nobody_asked");
    let answer = ok(json!({"steps": [approved_step(), blocked]}));
    assert_eq!(answer["requirements"][0]["verdict"], "must_ask");
    assert_eq!(answer["all_may_proceed"], false);
    assert_eq!(answer["blocked_steps"].as_array().unwrap().len(), 2);
}
