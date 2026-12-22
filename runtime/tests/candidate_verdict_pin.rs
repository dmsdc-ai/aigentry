//! U52 — an **independent** pin of I07's release-candidate verdict.
//!
//! Deliberately a different file from `tests/candidate_verdict.rs` and
//! `tests/candidate_verdict_op.rs`, which are their author's. These cases were
//! written from the I07 spec text and from the kernel source, before either of
//! those files was opened, so that agreement between them is evidence and not
//! an echo.
//!
//! This unit **reviews nothing**. It pins the answers a reviewer would have to
//! trust, so that the next verdict is a reading rather than a re-derivation and
//! a regression cannot pass silently.
//!
//! Every revision label, check id and digest below is a dummy. The kernel is
//! pure: it performs no IO, reads no clock, publishes nothing and installs
//! nothing, so every case here runs on any platform with no account, device or
//! socket. **No case needs a loopback socket.**

use aigentry_runtime::candidate_verdict::{verdict, CheckRow, Evidence, Outcome, RanOn, Verdict};
use aigentry_runtime::candidate_verdict_op::dispatch;
use aigentry_runtime::route;
use serde_json::{json, Value};

/// The op name, in one place: the only public name this unit depends on, and
/// provisional like every other.
const OP: &str = "candidate-verdict";

/// One required check, reported as passing on exactly this revision.
fn row(check: &str, outcome: Outcome, ran_on: &str) -> CheckRow {
    CheckRow {
        check: check.to_string(),
        outcome,
        ran_on: if ran_on.is_empty() {
            RanOn::NotObserved
        } else {
            RanOn::Revision(ran_on.to_string())
        },
    }
}

/// Evidence for `candidate`, requiring `required`, with `rows` reported.
fn evidence(candidate: &str, required: &[&str], rows: Vec<CheckRow>) -> Evidence {
    Evidence {
        candidate: candidate.to_string(),
        required: required.iter().map(|c| (*c).to_string()).collect(),
        rows,
    }
}

/// The op's answer for a payload, or its refusal.
fn ask(payload: Value) -> Result<Value, &'static str> {
    dispatch(OP, &payload)
}

#[test]
fn u52_1_every_required_check_passed_on_the_exact_revision_is_a_candidate() {
    let answer = verdict(&evidence(
        "1.2.3+aaaa",
        &["ci", "signature"],
        vec![
            row("ci", Outcome::Passed, "1.2.3+aaaa"),
            row("signature", Outcome::Passed, "1.2.3+aaaa"),
        ],
    ));
    assert_eq!(answer, Verdict::Candidate);
    assert!(answer.is_candidate());
}

#[test]
fn u52_2_a_required_check_with_no_outcome_is_pending_never_a_pass() {
    // The U19-1 class: an unobserved fact must not read as confirmed. Three
    // ways to be unobserved, each its own answer and none of them a pass.
    for absent in [
        row("signature", Outcome::NotObserved, "1.2.3+aaaa"),
        row("signature", Outcome::Passed, ""),
    ] {
        let answer = verdict(&evidence(
            "1.2.3+aaaa",
            &["ci", "signature"],
            vec![row("ci", Outcome::Passed, "1.2.3+aaaa"), absent.clone()],
        ));
        let Verdict::Undetermined { pending } = &answer else {
            panic!("an unobserved required check answered {answer:?}");
        };
        assert_eq!(pending.len(), 1, "{pending:?}");
        assert_eq!(pending[0].check, "signature");
        assert!(!answer.is_candidate());
    }
    // ...and a check nobody reported on at all is pending too, by its own
    // reason, which is not the same reason as a row that exists but is blank.
    let answer = verdict(&evidence(
        "1.2.3+aaaa",
        &["ci", "signature"],
        vec![row("ci", Outcome::Passed, "1.2.3+aaaa")],
    ));
    let Verdict::Undetermined { pending } = &answer else {
        panic!("an unreported required check answered {answer:?}");
    };
    assert_eq!(pending[0].check, "signature");
    assert!(!pending[0].reason.is_observed());
}

#[test]
fn u52_3_a_pass_on_another_revision_is_not_a_pass_on_this_one() {
    let answer = verdict(&evidence(
        "1.2.3+aaaa",
        &["ci"],
        vec![row("ci", Outcome::Passed, "1.2.3+bbbb")],
    ));
    // The revision is compared, not assumed; and this is an *observed*
    // negative, not a gap — somebody did report, about something else.
    let Verdict::NotCandidate { blocking } = &answer else {
        panic!("a pass on another revision answered {answer:?}");
    };
    assert_eq!(blocking.len(), 1);
    assert!(blocking[0].reason.is_observed());
    assert!(!answer.is_candidate());
}

/// A payload whose one row is `outcome` / `ran_on` as given.
fn payload_with(outcome: Value, ran_on: Value) -> Value {
    json!({
        "candidate": "1.2.3+aaaa",
        "required": ["ci"],
        "rows": [{"check": "ci", "outcome": outcome, "ran_on": ran_on}]
    })
}

#[test]
fn u52_4_nothing_is_coerced_a_word_is_an_outcome_and_a_number_is_not() {
    // `"passed"` is a word...
    assert_eq!(
        ask(payload_with(json!("passed"), json!("1.2.3+aaaa"))).expect("answered")["verdict"],
        "candidate"
    );
    // ...`1` is not an outcome...
    assert_eq!(
        ask(payload_with(json!(1), json!("1.2.3+aaaa"))),
        Err("candidate-verdict/invalid-outcome")
    );
    // ...and `true` is not a revision. Each refusal is named, and a refusal is
    // neither a pass nor an observed negative.
    assert_eq!(
        ask(payload_with(json!("passed"), json!(true))),
        Err("candidate-verdict/invalid-ran-on")
    );
}

#[test]
fn u52_5_two_blockers_are_both_returned_not_the_first() {
    let answer = verdict(&evidence(
        "1.2.3+aaaa",
        &["ci", "signature"],
        vec![
            row("ci", Outcome::Failed, "1.2.3+aaaa"),
            row("signature", Outcome::NotRun, "1.2.3+aaaa"),
        ],
    ));
    let Verdict::NotCandidate { blocking } = &answer else {
        panic!("two negatives answered {answer:?}");
    };
    let mut named: Vec<&str> = blocking.iter().map(|b| b.check.as_str()).collect();
    named.sort_unstable();
    assert_eq!(
        named,
        ["ci", "signature"],
        "only part of the scope: {blocking:?}"
    );
}

#[test]
fn u52_6_a_gap_and_a_negative_together_keep_the_whole_scope() {
    let answer = verdict(&evidence(
        "1.2.3+aaaa",
        &["ci", "signature", "sbom"],
        vec![
            row("ci", Outcome::Failed, "1.2.3+aaaa"),
            row("signature", Outcome::NotObserved, "1.2.3+aaaa"),
            row("sbom", Outcome::Passed, "1.2.3+aaaa"),
        ],
    ));
    // An observed negative decides the verdict...
    let Verdict::NotCandidate { blocking } = &answer else {
        panic!("a negative with a gap answered {answer:?}");
    };
    // ...and the gap is carried beside it, so the caller sees the whole scope
    // rather than only the first cause.
    let mut named: Vec<&str> = blocking.iter().map(|b| b.check.as_str()).collect();
    named.sort_unstable();
    assert_eq!(
        named,
        ["ci", "signature"],
        "the gap was dropped: {blocking:?}"
    );
    assert!(blocking.iter().any(|b| b.reason.is_observed()));
    assert!(blocking.iter().any(|b| !b.reason.is_observed()));
}

#[test]
fn u52_7_a_release_with_nothing_required_is_not_a_candidate_by_default() {
    // The spec expected this to be the unit's find. It is **not**: the kernel
    // already refuses to call an empty requirement set a pass. Pinned, so it
    // stays that way.
    let answer = verdict(&evidence("1.2.3+aaaa", &[], vec![]));
    assert_eq!(
        answer,
        Verdict::Undetermined {
            pending: Vec::new()
        },
        "a release with nothing required answered {answer:?}"
    );
    assert!(!answer.is_candidate());
    // The same through the boundary, where `required` is simply absent.
    let answer = ask(json!({"candidate": "1.2.3+aaaa"})).expect("answered");
    assert_eq!(answer["verdict"], "undetermined");
    assert_eq!(answer["candidate"], false);
    // A candidate nobody even named is a gap of its own, and not a rejection.
    let answer = ask(json!({"required": ["ci"]})).expect("answered");
    assert_eq!(answer["verdict"], "undetermined");
}

#[test]
fn u52_8_no_field_of_the_answer_can_be_read_as_a_release() {
    let answers = [
        ask(json!({"candidate": "1.2.3+aaaa", "required": ["ci"],
                   "rows": [{"check": "ci", "outcome": "passed", "ran_on": "1.2.3+aaaa"}]}))
        .expect("answered"),
        ask(json!({"candidate": "1.2.3+aaaa", "required": ["ci"],
                   "rows": [{"check": "ci", "outcome": "failed", "ran_on": "1.2.3+aaaa"}]}))
        .expect("answered"),
        ask(json!({"candidate": "1.2.3+aaaa", "required": ["ci"]})).expect("answered"),
    ];
    for answer in &answers {
        let obj = answer.as_object().expect("an object");
        for forbidden in [
            "released",
            "release",
            "published",
            "publish",
            "installed",
            "install",
            "signed",
            "approved",
            "promoted",
        ] {
            assert!(
                !obj.contains_key(forbidden),
                "{forbidden} is a field: {answer}"
            );
        }
        assert!(
            !answer.to_string().contains("release"),
            "the answer says release: {answer}"
        );
        // What is echoed is the caller's own required names, and nothing else:
        // not the candidate label, not a row's revision.
        assert!(
            !answer.to_string().contains("1.2.3+aaaa"),
            "the candidate label was echoed: {answer}"
        );
    }
    // A check nobody required never appears, even when a row reports on it.
    let answer = ask(json!({"candidate": "1.2.3+aaaa", "required": ["ci"],
                            "rows": [{"check": "ci", "outcome": "failed", "ran_on": "1.2.3+aaaa"},
                                     {"check": "nobody-asked", "outcome": "failed",
                                      "ran_on": "1.2.3+aaaa"}]}))
    .expect("answered");
    assert!(
        !answer.to_string().contains("nobody-asked"),
        "an unrequired check reached the answer: {answer}"
    );
}

/// The review that authorises `candidate-verdict`'s place on the generic
/// route. Prose, for a reader; the assertions below do not consult it, because
/// a const cannot witness anything about a file it is not read from.
///
/// > `Wave29bReview.md:28` — Route: `candidate-verdict`: yes — re-checked;
/// > the two kernels are independent.
///
/// In the staged base the name sits at `adapter/cli.mjs:72`; in this tree,
/// with the `joinlib18` overlay, the same name is at `:78`. That is the
/// reason the pin below reads the list's **contents** and cites no line: a
/// line number is not the thing being pinned and rots on the first edit
/// above it.
const ADAPTER_SURFACE: &str = include_str!("../adapter/cli.mjs");

/// The `ALLOWED_OPS` array as shipped, comments stripped, so a name that
/// appears only in a comment cannot be mistaken for a name on the route.
fn allowed_ops_body() -> String {
    let open = "export const ALLOWED_OPS = Object.freeze([";
    let start = ADAPTER_SURFACE
        .find(open)
        .expect("`ALLOWED_OPS` is declared in the adapter")
        + open.len();
    let rest = &ADAPTER_SURFACE[start..];
    let end = rest.find("]);").expect("the `ALLOWED_OPS` array is closed");
    rest[..end]
        .lines()
        .map(|line| match line.find("//") {
            Some(at) => &line[..at],
            None => line,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[test]
fn u52_9_the_op_is_reachable_today_over_the_engine_table_and_the_generic_route() {
    // Reachable over the engine's own table...
    let answer = route(
        OP,
        &json!({"candidate": "1.2.3+aaaa", "required": ["ci"],
                "rows": [{"check": "ci", "outcome": "passed", "ran_on": "1.2.3+aaaa"}]}),
    )
    .expect("routed");
    assert_eq!(answer["section"], "I07");
    assert_eq!(answer["verdict"], "candidate");

    // ...and present on the **shipped** generic route, read from the adapter
    // itself rather than restated here. Taking the name off that list is the
    // change this pin exists to catch, and nothing in this file can satisfy
    // the assertion on the adapter's behalf.
    let body = allowed_ops_body();
    assert!(
        body.contains(&format!("'{OP}'")),
        "`{OP}` is not on the shipped generic route: ALLOWED_OPS is{body}"
    );
    // The guard that makes the list mean anything, also read from the adapter.
    assert!(
        ADAPTER_SURFACE.contains("if (!ALLOWED_OPS.includes(op)) return"),
        "the adapter no longer refuses ops outside ALLOWED_OPS"
    );
    // A name in a comment is not a name on the route: the stripper must
    // actually strip, or the first assertion would pass on prose alone.
    assert!(!allowed_ops_body().contains("//"));
}

#[test]
fn u52_10_same_version_other_bytes_is_a_second_candidate_neither_promoted() {
    // Two builds of version 1.2.3 whose bytes differ. The label is opaque to
    // the kernel — compared, never parsed — so these are two candidates, and
    // the evidence for one says nothing about the other (`I.md:121`).
    let passed_on_aaaa = vec![row("ci", Outcome::Passed, "1.2.3+aaaa")];
    assert_eq!(
        verdict(&evidence("1.2.3+aaaa", &["ci"], passed_on_aaaa.clone())),
        Verdict::Candidate
    );
    // The *other* bytes of the same version are not promoted by that pass:
    // before its own comparison it is an observed negative on this candidate,
    // naming the other revision — not a silent inheritance.
    let other = verdict(&evidence("1.2.3+bbbb", &["ci"], passed_on_aaaa));
    let Verdict::NotCandidate { blocking } = &other else {
        panic!("the other bytes answered {other:?}");
    };
    assert_eq!(blocking[0].check, "ci");
    assert!(blocking[0].reason.is_observed());
    assert!(!other.is_candidate());
    // And both judgements stand side by side: asking about one does not
    // change the other, because the kernel keeps nothing between calls.
    assert_eq!(
        verdict(&evidence(
            "1.2.3+aaaa",
            &["ci"],
            vec![row("ci", Outcome::Passed, "1.2.3+aaaa")]
        )),
        Verdict::Candidate
    );
}

#[test]
fn u52_11_a_matching_digest_is_not_a_verified_signature_and_origin_is_held() {
    // I07's strongest sentence (`I.md:123`). The caller declares `signature`
    // and `origin` required, and reports a *passing digest* row.
    let answer = verdict(&evidence(
        "1.2.3+aaaa",
        &["digest", "signature", "origin"],
        vec![row("digest", Outcome::Passed, "1.2.3+aaaa")],
    ));
    // A digest that matches satisfies the digest check and **nothing else**:
    // the signature and the origin are still unobserved.
    let Verdict::Undetermined { pending } = &answer else {
        panic!("a bare digest match answered {answer:?}");
    };
    let mut named: Vec<&str> = pending.iter().map(|b| b.check.as_str()).collect();
    named.sort_unstable();
    assert_eq!(
        named,
        ["origin", "signature"],
        "a digest match stood in for a signature or an origin: {pending:?}"
    );
    // Held, which is a third answer: not a pass, and not the same as an
    // observed failure. Nobody has said the origin is wrong — nobody has said
    // anything.
    assert!(!answer.is_candidate());
    assert!(pending.iter().all(|b| !b.reason.is_observed()));
    // An origin somebody *did* check and reject is a different answer again,
    // so "unconfirmed" and "refused" can never be confused.
    let rejected = verdict(&evidence(
        "1.2.3+aaaa",
        &["digest", "signature", "origin"],
        vec![
            row("digest", Outcome::Passed, "1.2.3+aaaa"),
            row("signature", Outcome::Passed, "1.2.3+aaaa"),
            row("origin", Outcome::Failed, "1.2.3+aaaa"),
        ],
    ));
    assert!(matches!(rejected, Verdict::NotCandidate { .. }));
}
