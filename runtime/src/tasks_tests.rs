//! tasks_tests.rs — C01 lifecycle + C03 plan readiness contract tests.
//! Task 1384 / r75c3-1.
//!
//! Included by src/tasks.rs as `#[cfg(test)] #[path = "tasks_tests.rs"] mod tests;`.
//!
//! Build & run (no Cargo, no dependencies):
//!     rustc --test --edition 2021 -o "$TMPDIR/tasks_tests" tasks.rs && "$TMPDIR/tasks_tests"
//!
//! `use super::{..}` keeps this file usable both ways: as the test module of a
//! standalone `rustc --test src/tasks.rs` and as `tasks` inside a larger crate.
//!
//! Four groups, all expected to pass:
//!   baseline_*  — the transition/readiness subset: legal pairs, refusals with
//!                 the revision intact, and a deterministic ready list.
//!   contract_*  — the C01/C03 contract cases: result evidence, completion
//!                 event idempotency, verified-result gating, cycle and absent
//!                 prerequisite reporting.
//!   bugfix_*    — the C01 refusals added by task 1384: attempt mismatch,
//!                 blank fields, event-id conflict, revision overflow and
//!                 exact replay at the original revision.
//!   measured_*  — behaviour pinned but deliberately not changed here.

#![allow(dead_code)]

use super::{
    apply, apply_at, ready_set, Event, ExecState, PlanTask, Readiness, Rejection, Task, WorkStatus,
};

fn completion(event_id: &str) -> Event {
    Event::Complete {
        event_id: event_id.to_string(),
        attempt_id: "attempt-7".to_string(),
        result_ref: "record://task/t-1/result/1".to_string(),
    }
}

// ===========================================================================
// baseline — the supported subset (expected PASS)
// ===========================================================================

/// C01 상태와 복구: Created → Ready → Running → Completed, one revision per step.
#[test]
fn baseline_c01_normal_lifecycle_advances_one_revision_per_transition() {
    let t = Task::new("t-1");
    assert_eq!(t.state, ExecState::Created);
    assert_eq!(t.revision, 0);

    let t = apply(&t, &Event::Plan).expect("Created -> Ready").task;
    assert_eq!((t.state, t.revision), (ExecState::Ready, 1));

    let t = apply(
        &t,
        &Event::Start {
            attempt_id: "attempt-7".into(),
        },
    )
    .expect("Ready -> Running")
    .task;
    assert_eq!((t.state, t.revision), (ExecState::Running, 2));

    let done = apply(&t, &completion("evt-1")).expect("Running -> Completed");
    assert_eq!(
        (done.task.state, done.task.revision),
        (ExecState::Completed, 3)
    );
    assert!(done.transitioned);
    assert!(!done.duplicate);
}

/// C01: approval re-enters Ready rather than jumping straight to Running.
#[test]
fn baseline_c01_approval_path_returns_to_ready() {
    let t = Task::new("t-2").at(ExecState::Ready, 4);
    let waiting = apply(&t, &Event::RequireApproval)
        .expect("Ready -> WaitingApproval")
        .task;
    assert_eq!(
        (waiting.state, waiting.revision),
        (ExecState::WaitingApproval, 5)
    );

    let approved = apply(&waiting, &Event::Approve)
        .expect("WaitingApproval -> Ready")
        .task;
    assert_eq!((approved.state, approved.revision), (ExecState::Ready, 6));
}

/// C01-X: a terminated attempt asking to run again is refused, revision intact.
#[test]
fn baseline_c01x_finished_attempt_cannot_run_again() {
    for terminal in [
        ExecState::Completed,
        ExecState::Failed,
        ExecState::Cancelled,
    ] {
        let t = Task::new("t-3").at(terminal, 9);
        let err = apply(
            &t,
            &Event::Start {
                attempt_id: "attempt-8".into(),
            },
        )
        .expect_err("a terminal state must refuse Start");
        assert_eq!(
            err,
            Rejection::IllegalTransition {
                from: terminal,
                to: ExecState::Running
            }
        );
        assert_eq!(t.revision, 9, "a refusal must not move the revision");
        assert_eq!(t.state, terminal);
    }
}

/// C01-X: an execution notice arriving during approval is refused.
#[test]
fn baseline_c01x_run_notice_while_waiting_approval_is_refused() {
    let t = Task::new("t-4").at(ExecState::WaitingApproval, 2);
    let err = apply(
        &t,
        &Event::Start {
            attempt_id: "attempt-9".into(),
        },
    )
    .expect_err("WaitingApproval must not accept Start");
    assert_eq!(
        err,
        Rejection::IllegalTransition {
            from: ExecState::WaitingApproval,
            to: ExecState::Running
        }
    );
    assert_eq!(t.revision, 2);
}

/// C01 경계: "동일 revision의 다음 전이는 하나다".
#[test]
fn baseline_c01_second_transition_from_a_spent_revision_is_stale() {
    let t = Task::new("t-5").at(ExecState::Ready, 3);
    let first = apply_at(
        &t,
        3,
        &Event::Start {
            attempt_id: "attempt-1".into(),
        },
    )
    .expect("the first transition from revision 3");
    assert_eq!(first.task.revision, 4);

    let err = apply_at(&first.task, 3, &Event::Cancel).expect_err("revision 3 is spent");
    assert_eq!(
        err,
        Rejection::StaleRevision {
            stored: 4,
            offered: 3
        }
    );
}

/// C01 경계: WORK의 todo/doing/review/done를 내부 실행 상태로 덮지 않는다.
#[test]
fn baseline_c01b_execution_state_never_overwrites_the_work_board_value() {
    let t = Task::new("t-6")
        .at(ExecState::Running, 1)
        .with_work(WorkStatus::Review);
    let done = apply(&t, &completion("evt-2"))
        .expect("Running -> Completed")
        .task;
    assert_eq!(done.state, ExecState::Completed);
    assert_eq!(
        done.work,
        WorkStatus::Review,
        "the WORK board value is a separate state space"
    );
}

/// C03: the ready list is deterministic regardless of input order.
#[test]
fn baseline_c03_ready_list_is_deterministic() {
    let unordered = vec![
        PlanTask::new("c", &[], ExecState::Created),
        PlanTask::new("a", &[], ExecState::Created),
        PlanTask::new("b", &[], ExecState::Created),
    ];
    let reordered = vec![
        PlanTask::new("b", &[], ExecState::Created),
        PlanTask::new("c", &[], ExecState::Created),
        PlanTask::new("a", &[], ExecState::Created),
    ];
    let expected = Readiness::Ready(vec!["a".into(), "b".into(), "c".into()]);
    assert_eq!(ready_set(&unordered), expected);
    assert_eq!(ready_set(&reordered), expected);
}

/// C03-B: 독립 작업 하나가 막혀도 무관한 준비 작업은 실행 후보로 남는다.
#[test]
fn baseline_c03b_a_blocked_task_does_not_remove_an_unrelated_candidate() {
    let plan = vec![
        PlanTask::new("independent", &[], ExecState::Created),
        PlanTask::new("blocked", &["independent"], ExecState::Created),
    ];
    assert_eq!(
        ready_set(&plan),
        Readiness::Ready(vec!["independent".into()])
    );
}

/// C03: already running or finished tasks are not re-offered as candidates.
#[test]
fn baseline_c03_running_and_terminal_tasks_are_not_candidates() {
    let plan = vec![
        PlanTask::new("running", &[], ExecState::Running),
        PlanTask::new("done", &[], ExecState::Completed),
        PlanTask::new("open", &[], ExecState::Created),
    ];
    assert_eq!(ready_set(&plan), Readiness::Ready(vec!["open".into()]));
}

// ===========================================================================
// contract — not implemented yet (expected RED, behavioural)
// ===========================================================================

/// C01-N: 실행과 결과 검증을 거치면 Completed와 정확한 결과 참조 **한 개**가 남는다.
#[test]
fn contract_c01n_verified_completion_records_exactly_one_result_reference() {
    let t = Task::new("t-1").at(ExecState::Running, 2);
    let done = apply(&t, &completion("evt-1")).expect("Running -> Completed is already supported");

    assert_eq!(done.task.state, ExecState::Completed);
    assert_eq!(
        done.task.evidence.len(),
        1,
        "C01-N requires exactly one verified result reference after completion, got {:?}",
        done.task.evidence
    );
    assert_eq!(done.task.evidence[0].attempt_id, "attempt-7");
    assert_eq!(
        done.task.evidence[0].result_ref,
        "record://task/t-1/result/1"
    );
}

/// C01-B: 같은 완료 이벤트 재전송은 **추가 전이 없이** 이미 확인된 결과를 반환한다.
#[test]
fn contract_c01b_replayed_completion_event_is_idempotent() {
    let t = Task::new("t-1").at(ExecState::Running, 2);
    let first = apply(&t, &completion("evt-1"))
        .expect("first completion")
        .task;
    let settled_revision = first.revision;

    let replay = match apply(&first, &completion("evt-1")) {
        Ok(applied) => applied,
        Err(err) => panic!(
            "C01-B: replaying confirmed event evt-1 must return the confirmed result, got {err:?}"
        ),
    };

    assert!(
        replay.duplicate,
        "the replay must be reported as a duplicate"
    );
    assert!(
        !replay.transitioned,
        "the replay must not produce a further transition"
    );
    assert_eq!(
        replay.task.revision, settled_revision,
        "revision must not move on a replay"
    );
    assert_eq!(replay.task.state, ExecState::Completed);
}

/// C01-B / C01-N together: a replay must not add a second result reference.
#[test]
fn contract_c01b_replayed_completion_keeps_a_single_result_reference() {
    let t = Task::new("t-1").at(ExecState::Running, 2);
    let first = apply(&t, &completion("evt-1"))
        .expect("first completion")
        .task;

    let replay = match apply(&first, &completion("evt-1")) {
        Ok(applied) => applied.task,
        Err(err) => panic!("C01-B: the replay must be answered, not rejected: {err:?}"),
    };
    assert_eq!(
        replay.evidence.len(),
        1,
        "a replayed completion must not add a second result reference, got {:?}",
        replay.evidence
    );
}

/// C03-N: A와 B의 결과가 **모두 검증된 뒤에야** C가 준비된다.
#[test]
fn contract_c03n_dependant_waits_until_every_dependency_result_is_verified() {
    let plan = vec![
        PlanTask::new("a", &[], ExecState::Completed).verified(),
        // b finished but its result has not passed verification yet.
        PlanTask::new("b", &[], ExecState::Completed),
        PlanTask::new("c", &["a", "b"], ExecState::Created),
    ];
    assert_eq!(
        ready_set(&plan),
        Readiness::Ready(vec![]),
        "C03-N: c must not be ready while b's result is unverified"
    );

    let verified = vec![
        PlanTask::new("a", &[], ExecState::Completed).verified(),
        PlanTask::new("b", &[], ExecState::Completed).verified(),
        PlanTask::new("c", &["a", "b"], ExecState::Created),
    ];
    assert_eq!(ready_set(&verified), Readiness::Ready(vec!["c".into()]));
}

/// C03-X: A와 B가 서로 기다리면 순환 경로를 반환하고 두 작업 모두 실행하지 않는다.
#[test]
fn contract_c03x_mutual_dependency_reports_the_cycle_path() {
    let plan = vec![
        PlanTask::new("a", &["b"], ExecState::Created),
        PlanTask::new("b", &["a"], ExecState::Created),
    ];
    match ready_set(&plan) {
        Readiness::Cycle(path) => {
            assert!(
                path.contains(&"a".to_string()) && path.contains(&"b".to_string()),
                "the cycle path must name both tasks, got {path:?}"
            );
        }
        other => panic!("C03-X: a mutual dependency must be reported as a cycle, got {other:?}"),
    }
}

/// C03 상태와 복구: 없는 선행은 배정 전에 **표시한다**.
#[test]
fn contract_c03_absent_prerequisite_is_reported_not_silently_blocking() {
    let plan = vec![PlanTask::new("a", &["never-planned"], ExecState::Created)];
    match ready_set(&plan) {
        Readiness::MissingPrerequisites(missing) => {
            assert_eq!(missing, vec!["never-planned".to_string()]);
        }
        other => panic!(
            "C03: a prerequisite absent from the plan must be flagged before assignment, got {other:?}"
        ),
    }
}

// ===========================================================================
// bugfix — C01 cases missing from the transition function (expected RED)
// ===========================================================================

/// C01-X: Start names attempt A; a Complete carrying attempt B is a different
/// attempt and must be refused with the revision preserved.
#[test]
fn bugfix_c01x_complete_from_a_different_attempt_is_refused() {
    let ready = Task::new("t-10").at(ExecState::Ready, 1);
    let running = apply(
        &ready,
        &Event::Start {
            attempt_id: "attempt-A".into(),
        },
    )
    .expect("Ready -> Running")
    .task;
    assert_eq!(running.revision, 2);

    let mismatched = Event::Complete {
        event_id: "evt-10".into(),
        attempt_id: "attempt-B".into(),
        result_ref: "record://task/t-10/result/1".into(),
    };
    assert_eq!(
        apply(&running, &mismatched).expect_err("a completion for an unstarted attempt"),
        Rejection::AttemptMismatch {
            running: "attempt-A".into(),
            offered: "attempt-B".into()
        }
    );
    assert_eq!(running.revision, 2, "a refusal must not move the revision");
    assert_eq!(running.state, ExecState::Running);
}

/// C01-X: the matching attempt still completes, so the refusal above is not a
/// blanket rejection of completion.
#[test]
fn bugfix_c01n_complete_from_the_started_attempt_still_succeeds() {
    let ready = Task::new("t-11").at(ExecState::Ready, 1);
    let running = apply(
        &ready,
        &Event::Start {
            attempt_id: "attempt-A".into(),
        },
    )
    .expect("Ready -> Running")
    .task;
    let done = apply(
        &running,
        &Event::Complete {
            event_id: "evt-11".into(),
            attempt_id: "attempt-A".into(),
            result_ref: "record://task/t-11/result/1".into(),
        },
    )
    .expect("the started attempt must be able to complete")
    .task;
    assert_eq!(done.state, ExecState::Completed);
    assert_eq!(done.evidence.len(), 1);
}

/// C01 입력: "ID의 정확한 바이트를 보존한다" — a blank id or a blank result
/// reference is not a preservable value; it must be refused, not stored.
#[test]
fn bugfix_c01_blank_ids_or_blank_result_reference_are_refused() {
    let running = Task::new("t-12").at(ExecState::Running, 2);
    let blanks = [
        Event::Complete {
            event_id: "".into(),
            attempt_id: "attempt-7".into(),
            result_ref: "record://r".into(),
        },
        Event::Complete {
            event_id: "evt-12".into(),
            attempt_id: "".into(),
            result_ref: "record://r".into(),
        },
        Event::Complete {
            event_id: "evt-12".into(),
            attempt_id: "attempt-7".into(),
            result_ref: "".into(),
        },
        Event::Fail {
            event_id: "".into(),
        },
    ];
    let fields = ["event_id", "attempt_id", "result_ref", "event_id"];
    for (event, field) in blanks.into_iter().zip(fields) {
        assert_eq!(
            apply(&running, &event).expect_err("a blank field must be refused"),
            Rejection::BlankField { field }
        );
    }

    let ready = Task::new("t-12b").at(ExecState::Ready, 1);
    assert_eq!(
        apply(
            &ready,
            &Event::Start {
                attempt_id: "".into()
            }
        )
        .expect_err("blank attempt id"),
        Rejection::BlankField {
            field: "attempt_id"
        }
    );
    assert_eq!(ready.revision, 1);
}

/// C01-B is an *idempotency* rule, not an overwrite rule: a second event that
/// reuses a confirmed event id with a different body is a conflict and must be
/// refused rather than silently answered with the first body.
#[test]
fn bugfix_c01b_same_event_id_with_a_different_body_is_a_conflict() {
    let running = Task::new("t-13").at(ExecState::Running, 2);
    let first = apply(&running, &completion("evt-13"))
        .expect("first completion")
        .task;

    let tampered = Event::Complete {
        event_id: "evt-13".into(),
        attempt_id: "attempt-7".into(),
        result_ref: "record://task/t-13/result/SWAPPED".into(),
    };
    assert_eq!(
        apply(&first, &tampered).expect_err("a reused event id with a different body"),
        Rejection::EventConflict {
            event_id: "evt-13".into()
        }
    );
    assert_eq!(
        first.evidence.len(),
        1,
        "the conflict must not add a result reference"
    );
    assert_eq!(first.evidence[0].result_ref, "record://task/t-1/result/1");
}

/// C01 경계: the revision counter is a u64; a task already at `u64::MAX` must
/// refuse the next transition instead of panicking or wrapping to 0.
#[test]
fn bugfix_c01_revision_overflow_is_refused_without_panicking() {
    let saturated = Task::new("t-14").at(ExecState::Ready, u64::MAX);
    let err = apply(
        &saturated,
        &Event::Start {
            attempt_id: "attempt-A".into(),
        },
    )
    .expect_err("a saturated revision must be refused, not wrapped");
    assert_eq!(err, Rejection::RevisionOverflow { stored: u64::MAX });
    assert_eq!(
        saturated.revision,
        u64::MAX,
        "the refusal must leave the revision intact"
    );
    assert_eq!(saturated.state, ExecState::Ready);
}

/// C01-B via `apply_at`: a confirmed event replayed with the revision it was
/// originally confirmed at is the *same* delivery, so it is answered from the
/// ledger rather than rejected as stale.
#[test]
fn bugfix_c01b_exact_replay_at_the_original_revision_is_answered_not_stale() {
    let running = Task::new("t-15").at(ExecState::Running, 2);
    let first = apply_at(&running, 2, &completion("evt-15"))
        .expect("first completion")
        .task;
    assert_eq!(first.revision, 3);

    let replay = apply_at(&first, 2, &completion("evt-15"))
        .expect("an exact replay of a confirmed event must be answered from the ledger");
    assert!(replay.duplicate);
    assert!(!replay.transitioned);
    assert_eq!(
        replay.task.revision, 3,
        "a replay must not move the revision"
    );
    assert_eq!(replay.task.evidence.len(), 1);
}

/// The stale-revision guard still applies to anything that is not an exact
/// replay of a confirmed event.
#[test]
fn bugfix_c01_stale_revision_still_rejected_for_a_new_event() {
    let running = Task::new("t-16").at(ExecState::Running, 2);
    let first = apply_at(&running, 2, &completion("evt-16"))
        .expect("first completion")
        .task;
    let err = apply_at(
        &first,
        2,
        &Event::Fail {
            event_id: "evt-17".into(),
        },
    )
    .expect_err("a new event offered at a spent revision is stale");
    assert_eq!(
        err,
        Rejection::StaleRevision {
            stored: 3,
            offered: 2
        }
    );
}

/// Measurement only (C03, other owner's route): a plan that declares the same
/// id twice currently yields that id twice in the ready list. Reporting it
/// needs a channel `Readiness` does not have — all three variants carry a
/// different meaning — and this task must not change those variants, so the
/// present behaviour is pinned here rather than fixed.
#[test]
fn measured_c03_duplicate_plan_ids_are_not_reported_by_the_current_readiness() {
    let plan = vec![
        PlanTask::new("a", &[], ExecState::Created),
        PlanTask::new("a", &[], ExecState::Created),
    ];
    assert_eq!(
        ready_set(&plan),
        Readiness::Ready(vec!["a".into(), "a".into()])
    );
}

/// C01-B 경계: the replay ledger must distinguish two *different* completion
/// bodies that only differ in where a `\u{1f}` byte falls. Joining the fields
/// with that byte makes `("a\u{1f}b", "c")` and `("a", "b\u{1f}c")` one string,
/// so the second delivery would be answered as a silent duplicate instead of a
/// conflict. The body is compared structurally, so the fields stay distinct.
#[test]
fn bugfix_c01b_unit_separator_in_a_field_does_not_collide_with_another_body() {
    let running = Task::new("t-30").at(ExecState::Running, 1);
    let first = Event::Complete {
        event_id: "evt-30".into(),
        attempt_id: "a\u{1f}b".into(),
        result_ref: "c".into(),
    };
    let other = Event::Complete {
        event_id: "evt-30".into(),
        attempt_id: "a".into(),
        result_ref: "b\u{1f}c".into(),
    };
    let stored = apply(&running, &first).expect("first completion").task;

    let err = apply(&stored, &other).expect_err("a reused id with a different body is a conflict");
    assert_eq!(
        err,
        Rejection::EventConflict {
            event_id: "evt-30".into()
        }
    );

    let replay = apply(&stored, &first).expect("the exact body is still a replay");
    assert!(replay.duplicate);
    assert_eq!(replay.task.evidence.len(), 1);
    assert_eq!(replay.task.evidence[0].attempt_id, "a\u{1f}b");
    assert_eq!(replay.task.evidence[0].result_ref, "c");
}

/// C01 경계: the ledger shortcut in `apply_at` exists so that an *exact*
/// replay arriving at the revision it was confirmed at is not mistaken for a
/// second transition. A revision the store has never reached is not that case:
/// it is a caller out of step, and must still be refused.
#[test]
fn bugfix_c01_replay_offered_at_a_future_revision_is_still_rejected() {
    let running = Task::new("t-31").at(ExecState::Running, 2);
    let stored = apply_at(&running, 2, &completion("evt-31"))
        .expect("first completion")
        .task;
    assert_eq!(stored.revision, 3);

    let err = apply_at(&stored, 9, &completion("evt-31"))
        .expect_err("a replay from a revision the store never reached is stale");
    assert_eq!(
        err,
        Rejection::StaleRevision {
            stored: 3,
            offered: 9
        }
    );

    let replay = apply_at(&stored, 3, &completion("evt-31")).expect("exact replay still answered");
    assert!(replay.duplicate);
    assert!(!replay.transitioned);
    assert_eq!(replay.task.revision, 3);
}
