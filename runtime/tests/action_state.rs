//! Is an action a screen is offering still valid, and is this the same
//! request we already have?
//!
//! Two clauses decided offline, with no pixels in them: an offered action
//! goes stale when the plan or the target generation moves under it, and two
//! clicks carrying one request id are one request.
//!
//! Three rules sit under nearly every case here.
//!
//! * **An unobserved value is never "still live".** A screen that did not
//!   re-query has not learned that nothing changed; it has learned nothing.
//!   The answer is `Unknown`, and an action nobody checked is not offered.
//! * **Duplicate is decided by the request id, not by timing.** This kernel
//!   has no clock and cannot have one.
//! * **Unsupported is its own answer** and no branch may turn it into a
//!   success.

use aigentry_runtime::action_state::{
    decide, ActionId, Current, Observed, Offered, RequestId, Seen, Verdict, What, Why,
};

// ── fixtures ──────────────────────────────────────────────────────────────

fn action(name: &str) -> ActionId {
    ActionId::new(name).expect("a dummy action name is a label")
}

fn request(id: &str) -> RequestId {
    RequestId::new(id).expect("a dummy request id is a label")
}

/// An action offered from plan 7, generation 3, under request `r-1`.
fn offered() -> Offered {
    Offered {
        action: action("apply-plan"),
        plan: 7,
        generation: 3,
        request: request("r-1"),
    }
}

/// What the screen saw when it re-queried: both values, both observed.
fn current(plan: u64, generation: u64) -> Current {
    Current {
        plan: Observed::Present(plan),
        generation: Observed::Present(generation),
    }
}

/// Nothing has been seen before; the first click.
fn first_click() -> Seen {
    Seen::default()
}

/// A history the caller **stated**. Every case below that passes a history
/// is passing one somebody supplied; a history nobody supplied is its own
/// case, and answers differently on purpose.
fn stated(seen: &Seen) -> Observed<Seen> {
    Observed::Present(seen.clone())
}

// ── still, and stale ──────────────────────────────────────────────────────

/// Nothing moved under the action, and both values were actually looked at.
#[test]
fn an_action_whose_plan_and_generation_are_unchanged_is_still_offered() {
    assert_eq!(
        decide(&offered(), &current(7, 3), &stated(&first_click())),
        Verdict::Still
    );
}

/// The target moved on. The button is for a world that is gone.
#[test]
fn an_action_whose_generation_moved_is_stale() {
    assert_eq!(
        decide(&offered(), &current(7, 4), &stated(&first_click())),
        Verdict::Stale(What::GenerationChanged)
    );
}

/// The plan moved on, which is a different staleness and says so.
#[test]
fn an_action_whose_plan_moved_is_stale_for_that_reason() {
    assert_eq!(
        decide(&offered(), &current(8, 3), &stated(&first_click())),
        Verdict::Stale(What::PlanChanged)
    );
}

/// Both moved. `Both` is its own answer and is not silently reported as
/// whichever of the two happens to be checked first: an operator told only
/// "the plan changed" would re-read one thing and miss the other.
#[test]
fn an_action_with_both_values_moved_says_both() {
    let verdict = decide(&offered(), &current(8, 4), &stated(&first_click()));
    assert_eq!(verdict, Verdict::Stale(What::Both));
    assert_ne!(verdict, Verdict::Stale(What::PlanChanged));
    assert_ne!(verdict, Verdict::Stale(What::GenerationChanged));
}

/// Ahead is not current. A generation beyond the one the action was offered
/// from is still a generation the action was not offered from, and treating
/// "newer" as "fine" is how a button for an old world survives.
#[test]
fn a_generation_ahead_of_the_offer_is_stale_and_not_still() {
    let verdict = decide(&offered(), &current(7, 99), &stated(&first_click()));
    assert_eq!(verdict, Verdict::Stale(What::GenerationChanged));
    assert_ne!(verdict, Verdict::Still);
}

// ── unobserved never permits ──────────────────────────────────────────────

/// The screen did not re-query the generation. That is not "unchanged".
#[test]
fn an_unobserved_generation_is_unknown_and_never_still() {
    let current = Current {
        plan: Observed::Present(7),
        generation: Observed::NotObserved,
    };
    let verdict = decide(&offered(), &current, &stated(&first_click()));
    assert_eq!(verdict, Verdict::Unknown(Why::GenerationNotObserved));
    assert_ne!(verdict, Verdict::Still);
}

/// The same rule on the other field, and named for that field: an operator
/// has to know which of the two nobody looked at.
#[test]
fn an_unobserved_plan_is_unknown_and_names_the_plan() {
    let current = Current {
        plan: Observed::NotObserved,
        generation: Observed::Present(3),
    };
    assert_eq!(
        decide(&offered(), &current, &stated(&first_click())),
        Verdict::Unknown(Why::PlanNotObserved)
    );
}

/// Neither was observed. Still `Unknown`, and it reports the plan — the
/// first thing to go and look at — rather than inventing a third reason.
#[test]
fn neither_value_observed_is_unknown_and_not_still() {
    let current = Current {
        plan: Observed::NotObserved,
        generation: Observed::NotObserved,
    };
    let verdict = decide(&offered(), &current, &stated(&first_click()));
    assert_eq!(verdict, Verdict::Unknown(Why::PlanNotObserved));
    assert_ne!(verdict, Verdict::Still);
}

/// An absent value is not an unobserved one, and neither is live.
///
/// "The screen looked and there is no plan" and "the screen did not look"
/// are different facts. Neither may be answered `Still`; the first is not a
/// staleness either, because nothing is there to have changed.
#[test]
fn an_absent_value_is_not_still_and_is_not_an_observation_of_sameness() {
    let current = Current {
        plan: Observed::Absent,
        generation: Observed::Present(3),
    };
    let verdict = decide(&offered(), &current, &stated(&first_click()));
    assert_ne!(verdict, Verdict::Still);
    // Its own word: the case's first sentence is a claim about the answer
    // and not only about the input, so the answer has to carry it.
    assert_eq!(verdict, Verdict::Unknown(Why::PlanAbsent));
    assert_ne!(verdict, Verdict::Unknown(Why::PlanNotObserved));
}

// ── one request, however many clicks ──────────────────────────────────────

/// Two clicks carrying one request id are one request, and the second is
/// told which request it already is — not merely that it is a repeat.
#[test]
fn the_same_request_arriving_twice_is_one_request() {
    let mut seen = first_click();
    assert_eq!(
        decide(&offered(), &current(7, 3), &stated(&seen)),
        Verdict::Still
    );
    seen.record(&request("r-1"));

    assert_eq!(
        decide(&offered(), &current(7, 3), &stated(&seen)),
        Verdict::Duplicate(request("r-1"))
    );
}

/// Recording the same id again does not make a third request, and does not
/// change the answer: one decision, not two.
#[test]
fn recording_one_request_twice_still_answers_one_duplicate() {
    let mut seen = first_click();
    seen.record(&request("r-1"));
    let first = decide(&offered(), &current(7, 3), &stated(&seen));
    seen.record(&request("r-1"));
    let second = decide(&offered(), &current(7, 3), &stated(&seen));
    assert_eq!(first, second);
    assert_eq!(seen.len(), 1, "one id recorded twice became two requests");
}

/// Two *different* requests for one action are two requests. Deduplicating
/// by action would make a legitimate second attempt disappear.
#[test]
fn two_different_requests_for_one_action_are_not_duplicates() {
    let mut seen = first_click();
    seen.record(&request("r-1"));

    let second = Offered {
        request: request("r-2"),
        ..offered()
    };
    assert_eq!(
        decide(&second, &current(7, 3), &stated(&seen)),
        Verdict::Still
    );
}

/// The same request id against a *different* action is still that request.
/// The id is the unit of identity here, which is what makes the rule hold
/// without a clock.
#[test]
fn the_request_id_and_not_the_action_decides_duplication() {
    let mut seen = first_click();
    seen.record(&request("r-1"));

    let elsewhere = Offered {
        action: action("discard-plan"),
        ..offered()
    };
    assert_eq!(
        decide(&elsewhere, &current(7, 3), &stated(&seen)),
        Verdict::Duplicate(request("r-1"))
    );
}

// ── unsupported is never a success ────────────────────────────────────────

/// An action this engine does not support answers `Unsupported`, and that
/// answer is reachable from nothing else and collapses into nothing else.
#[test]
fn an_unsupported_action_is_its_own_verdict() {
    let unsupported = Offered {
        action: action("summon-a-pony"),
        ..offered()
    };
    // Even with everything else perfectly current and a first click, it is
    // not `Still`: the happiest possible surroundings must not promote it.
    let verdict = decide(&unsupported, &current(7, 3), &stated(&first_click()));
    assert_eq!(verdict, Verdict::Unsupported);
    assert_ne!(verdict, Verdict::Still);
}

/// And it stays `Unsupported` in every surrounding, so no branch anywhere
/// can render it as a success.
///
/// The combinations are walked rather than argued: stale, unknown, duplicate
/// and current, each of which reaches `decide` by a different path.
#[test]
fn no_surrounding_turns_an_unsupported_action_into_a_success() {
    let unsupported = Offered {
        action: action("summon-a-pony"),
        ..offered()
    };
    let mut seen = first_click();
    seen.record(&request("r-1"));

    let worlds = [
        current(7, 3),
        current(8, 4),
        Current {
            plan: Observed::NotObserved,
            generation: Observed::Present(3),
        },
        Current {
            plan: Observed::Present(7),
            generation: Observed::NotObserved,
        },
        Current {
            plan: Observed::Absent,
            generation: Observed::Absent,
        },
    ];
    for world in &worlds {
        // The third is a history nobody stated, which withholds everywhere
        // else: an unsupported action is still unsupported against it.
        for history in [stated(&first_click()), stated(&seen), Observed::NotObserved] {
            let verdict = decide(&unsupported, world, &history);
            assert_eq!(verdict, Verdict::Unsupported, "{world:?} / {history:?}");
            assert!(
                !verdict.is_actionable(),
                "an unsupported action was offered"
            );
        }
    }
}

/// `Still` is the only verdict an action may be taken on, and the kernel
/// says so itself rather than leaving each caller to decide.
#[test]
fn only_a_still_verdict_is_actionable() {
    assert!(Verdict::Still.is_actionable());
    for verdict in [
        Verdict::Stale(What::PlanChanged),
        Verdict::Stale(What::GenerationChanged),
        Verdict::Stale(What::Both),
        Verdict::Duplicate(request("r-1")),
        Verdict::Unsupported,
        Verdict::Unknown(Why::PlanNotObserved),
        Verdict::Unknown(Why::GenerationNotObserved),
    ] {
        assert!(!verdict.is_actionable(), "{verdict:?} was offered as live");
    }
}

// ── the payload boundary refuses rather than coerces ─────────────────────

/// A plan or generation that is not a non-negative integer is **refused**,
/// never quietly read as the current value.
///
/// Coercion is the danger: a `"7"`, a `7.5` or a `1e400` that became the
/// value the screen currently holds would answer `Still` for an action
/// nobody established was current. Each of these is refused by name.
#[test]
fn a_plan_or_generation_that_is_not_a_whole_number_is_refused() {
    use serde_json::{json, Value};
    let bad = [
        json!("7"),
        json!(7.5),
        // Written as text, because this is how it arrives on the wire and
        // because the Rust compiler will not hold it as a literal at all.
        serde_json::from_str("1e400").unwrap_or(Value::String("1e400".to_owned())),
        json!(-1),
        json!([7]),
        json!({ "value": 7 }),
        json!(true),
        // Beyond what a u64 can hold: a silent wrap is the same defect.
        json!(18_446_744_073_709_551_616u128.to_string()),
    ];
    for value in bad {
        for field in ["plan", "generation"] {
            let mut current = json!({ "plan": 7, "generation": 3 });
            current[field] = value.clone();
            let answer = aigentry_runtime::action_state_op::dispatch(
                "action-state",
                &json!({
                    "offered": {
                        "action": "apply-plan", "plan": 7, "generation": 3, "request": "r-1"
                    },
                    "current": current,
                    "seen": []
                }),
            );
            assert!(
                answer.is_err(),
                "{field} = {value} was accepted and became a value"
            );
            let refusal = answer.unwrap_err();
            assert!(
                refusal.starts_with("action-state/"),
                "the refusal is not this op's own word: {refusal}"
            );
            // Refused, and emphatically not answered as a live action.
            assert_ne!(refusal, "action-state/still");
        }
    }
}

/// An explicit `null` is not refused — it is how the wire says "looked, and
/// there is nothing there", which is a fact a caller is entitled to state.
///
/// It is in this file next to the refusals because it shares their whole
/// point: it is **never coerced into the current value**, so it can never
/// answer `still`. The spec's refusal list names a string, a float and an
/// overflowing number, and not this; the distinction is that those three are
/// a caller meaning a number and getting it wrong, while `null` is a caller
/// meaning exactly what it says.
#[test]
fn an_explicit_null_is_an_absent_value_and_never_a_live_one() {
    use serde_json::json;
    for field in ["plan", "generation"] {
        let mut current = json!({ "plan": 7, "generation": 3 });
        current[field] = json!(null);
        let answer = aigentry_runtime::action_state_op::dispatch(
            "action-state",
            &json!({
                "offered": {
                    "action": "apply-plan", "plan": 7, "generation": 3, "request": "r-1"
                },
                "current": current,
                "seen": []
            }),
        )
        .expect("an absent value is a statement, not a malformed payload");
        assert_eq!(answer["verdict"], "unknown", "{field}");
        assert_eq!(answer["actionable"], false, "{field}");
        assert_ne!(answer["verdict"], "still", "{field}");
    }
}

/// A refused payload never produces a verdict at all — not `Unknown` and
/// certainly not `Still`. A refusal and an answer are different things.
#[test]
fn a_refused_payload_produces_no_verdict() {
    use serde_json::json;
    let answer = aigentry_runtime::action_state_op::dispatch(
        "action-state",
        &json!({
            "offered": { "action": "apply-plan", "plan": "7", "generation": 3, "request": "r-1" },
            "current": { "plan": 7, "generation": 3 },
            "seen": []
        }),
    );
    assert!(answer.is_err());
}

// ── no clock, no IO ───────────────────────────────────────────────────────

/// The kernel reads no clock and performs no IO, checked against its source.
///
/// This is what makes "duplicate is decided by the request id, not by
/// timing" a fact about the code rather than a promise in a comment: a
/// kernel that could read the time could start deduplicating by it, and the
/// next person to touch this file would have no reason not to.
///
/// A source scan is what a single-crate check can do here. It is honest
/// about its own reach: it knows the names a clock or a file arrives under
/// in this tree, and it would not catch a reader reached through some
/// further indirection.
#[test]
fn the_kernel_reads_no_clock_and_touches_no_file() {
    let source = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/action_state.rs"),
    )
    .expect("the kernel this file is about");

    let code: String = source
        .lines()
        .filter(|line| {
            let t = line.trim_start();
            !t.starts_with("//") && !t.starts_with("///") && !t.starts_with("//!")
        })
        .collect::<Vec<_>>()
        .join("\n");

    for forbidden in [
        "SystemTime",
        "Instant",
        "now()",
        "elapsed",
        "Duration",
        "std::fs",
        "File",
        "read_to_string",
        "OpenOptions",
        "Path",
        "std::net",
        "TcpStream",
        "Command",
        "spawn",
        "std::env",
        "var(",
        "thread",
        "sleep",
        "rand",
    ] {
        assert!(
            !code.contains(forbidden),
            "the kernel names `{forbidden}`, so it is no longer pure over its input"
        );
    }
}

/// Deciding twice on the same input gives the same answer.
///
/// The observable half of the rule above: a kernel that had a hidden input —
/// a clock, a counter, a cached read — would be free to answer differently
/// the second time, and this is what would catch it.
#[test]
fn the_same_input_always_decides_the_same_way() {
    let mut seen = first_click();
    seen.record(&request("r-9"));
    let worlds = [
        current(7, 3),
        current(8, 4),
        Current {
            plan: Observed::NotObserved,
            generation: Observed::Present(3),
        },
    ];
    for world in &worlds {
        let first = decide(&offered(), world, &stated(&seen));
        for _ in 0..64 {
            assert_eq!(
                decide(&offered(), world, &stated(&seen)),
                first,
                "{world:?}"
            );
        }
    }
}

// ── a history nobody supplied is not a history with nothing in it ────────

/// An absent `seen` key is **history not observed**, and never an empty one.
///
/// This is rule 1 applied where it was missing. Everywhere else an unobserved
/// fact withholds the actionable answer; read as an empty list it does the
/// opposite, and it is the only input that can turn a request already served
/// into a live one. The caller that omitted the key did not state that it
/// had served nothing — it stated nothing at all.
#[test]
fn a_history_that_was_not_supplied_is_not_an_empty_history() {
    use serde_json::json;
    let answer = aigentry_runtime::action_state_op::dispatch(
        "action-state",
        &json!({
            "offered": { "action": "apply-plan", "plan": 7, "generation": 3, "request": "r-1" },
            "current": { "plan": 7, "generation": 3 }
        }),
    )
    .expect("a request without a history is still a well-formed request");
    assert_eq!(
        answer["verdict"], "unknown",
        "an unobserved history answered"
    );
    assert_eq!(
        answer["actionable"], false,
        "a request may run on no history"
    );
}

/// An explicit empty list is a statement, and keeps its meaning: the caller
/// looked, and has served nothing. That answer stays actionable.
#[test]
fn an_empty_history_that_was_supplied_still_answers() {
    use serde_json::json;
    let answer = aigentry_runtime::action_state_op::dispatch(
        "action-state",
        &json!({
            "offered": { "action": "apply-plan", "plan": 7, "generation": 3, "request": "r-1" },
            "current": { "plan": 7, "generation": 3 },
            "seen": []
        }),
    )
    .expect("an observed empty history is a history");
    assert_eq!(answer["verdict"], "still");
    assert_eq!(answer["actionable"], true);
}

// ── looked and found nothing is not nobody looked ───────────────────────

/// A value that was looked for and is not there keeps its own word.
///
/// Both answers withhold, so nothing unsafe follows from merging them — but
/// the type carries the distinction three lines above the place the answer
/// throws it away, and the two send an operator different places: one is
/// "no plan exists", the other is "nobody has said". An answer that cannot
/// tell them apart cannot be used to say either.
#[test]
fn a_value_looked_for_and_absent_is_not_a_value_nobody_looked_at() {
    use serde_json::json;
    let base = |plan: serde_json::Value| {
        let mut current = serde_json::Map::new();
        current.insert("plan".to_owned(), plan);
        current.insert("generation".to_owned(), json!(3));
        aigentry_runtime::action_state_op::dispatch(
            "action-state",
            &json!({
                "offered": {
                    "action": "apply-plan", "plan": 7, "generation": 3, "request": "r-1"
                },
                "current": current,
                "seen": []
            }),
        )
        .expect("a well-formed request")
    };
    let absent = base(json!(null));
    assert_eq!(
        absent["verdict"], "unknown",
        "an absent value is not a value"
    );
    assert_eq!(absent["actionable"], false);
    // The two withhold alike and are reported apart.
    let unobserved = aigentry_runtime::action_state_op::dispatch(
        "action-state",
        &json!({
            "offered": { "action": "apply-plan", "plan": 7, "generation": 3, "request": "r-1" },
            "current": { "generation": 3 },
            "seen": []
        }),
    )
    .expect("a well-formed request");
    assert_ne!(
        absent["not_observed"], unobserved["not_observed"],
        "looked-and-absent and nobody-looked share one word"
    );
}
