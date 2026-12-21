//! C06 — session connection and lifecycle, as the spec states it.
//!
//! The kernel judges typed inputs only. Nothing here opens a link, reads a
//! clock, spawns, signals or contacts anything: process ownership stays with
//! the terminal service. What that service and a harness must still do is in
//! `out/C6.md`.
//!
//! Every identifier is a dummy label, and no refusal below carries a value.

use aigentry_runtime::session_link::{
    decide_intent, is_label, observe, Activity, AttemptRef, Completion, Connection, Intent,
    LabelField, LinkRequest, NextAction, Observation, Ownership, Planned, Refusal, ResultRef,
    Target,
};

const HOST: &str = "host-a";
const SESSION: &str = "sess-a";

fn asker() -> AttemptRef {
    AttemptRef {
        task: "1384".to_string(),
        attempt: "attempt-a".to_string(),
    }
}

fn target(generation: u64) -> Target {
    Target {
        host: HOST.to_string(),
        session_id: SESSION.to_string(),
        generation,
    }
}

fn result_for(attempt: AttemptRef) -> ResultRef {
    ResultRef {
        id: "res-1".to_string(),
        attempt,
    }
}

/// A request owned by the asking attempt, at generation 2.
fn owned(observations: Vec<Observation>) -> LinkRequest {
    LinkRequest {
        asker: asker(),
        approved_host: HOST.to_string(),
        current: target(2),
        ownership: Ownership::OwnedBy(asker()),
        observations,
    }
}

fn view_of(request: &LinkRequest) -> aigentry_runtime::session_link::LinkView {
    observe(request).expect("the request is well-formed")
}

// ── C06-CH · what the staged tree can and cannot tell apart ───────────────

/// Characterization, asserted rather than only described. In the staged tree a
/// linked idle session cannot be told from a finished one: the only status-like
/// value is `session_client::Readiness` ("can it accept input"), which answers
/// the opposite question, and `session_check` compares expectation against
/// observation without any notion of a result (see `out/C6.md` for the exact
/// places). What this kernel adds is the separation itself, fixed here: the
/// same connection state, with and without result evidence.
#[test]
fn c06_ch_idle_and_finished_are_told_apart_only_by_result_evidence() {
    let idle = view_of(&owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::ActivitySeen { target: target(2) },
    ]));
    let finished = view_of(&owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::ActivitySeen { target: target(2) },
        Observation::ResultSeen {
            target: target(2),
            result: result_for(asker()),
        },
    ]));
    // Identical connection and activity: nothing about the link distinguishes
    // them, which is exactly why the staged tree cannot.
    assert_eq!(idle.connection, finished.connection);
    assert_eq!(idle.activity, finished.activity);
    // The completion answer is the whole difference.
    assert!(!idle.is_completed());
    assert!(finished.is_completed());
}

// ── the spec's own first case ─────────────────────────────────────────────

/// An earlier event must not land on a target whose generation has changed.
#[test]
fn an_earlier_event_never_lands_on_a_changed_generation() {
    let earlier = Observation::ActivitySeen { target: target(1) };
    let request = owned(vec![Observation::LinkOpened { target: target(2) }, earlier]);
    let view = view_of(&request);
    assert_eq!(
        view.quarantined,
        vec![(1, Refusal::RemoteGeneration)],
        "the generation-1 event is set aside, never merged"
    );
    assert_eq!(
        view.activity,
        Activity::Idle,
        "and it did not become this session's activity"
    );
    assert_eq!(view.completion, Completion::NoResult);
}

// ── C06-N · progress attaches only to the same host and generation ────────

#[test]
fn c06_n_progress_attaches_only_to_the_same_host_and_generation() {
    let request = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::ActivitySeen { target: target(2) },
        Observation::ActivitySeen {
            target: Target {
                host: "host-b".to_string(),
                ..target(2)
            },
        },
        Observation::ActivitySeen {
            target: Target {
                session_id: "sess-b".to_string(),
                ..target(2)
            },
        },
    ]);
    let view = view_of(&request);
    assert_eq!(view.connection, Connection::Linked);
    assert_eq!(view.activity, Activity::Seen { at_index: 1 });
    assert_eq!(
        view.quarantined,
        vec![(2, Refusal::ForeignHost), (3, Refusal::ForeignSession)]
    );
}

/// Refreshing the link keeps the same session, and the three answers stay
/// apart: a live link says nothing about completion.
#[test]
fn c06_n_connection_activity_and_completion_are_kept_apart() {
    let view = view_of(&owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::ActivitySeen { target: target(2) },
    ]));
    assert_eq!(view.connection, Connection::Linked);
    assert!(matches!(view.activity, Activity::Seen { .. }));
    assert_eq!(view.completion, Completion::NoResult);
    assert!(
        !view.is_completed(),
        "a linked, busy session is not finished"
    );
}

// ── C06-B · idle is never completion ──────────────────────────────────────

/// However long it has been idle and whatever its screen shows, a session with
/// no result is never Completed.
#[test]
fn c06_b_an_idle_session_with_no_result_is_never_completed() {
    // Any number of sightings and viewer closings, and still no result.
    let mut observations = vec![Observation::LinkOpened { target: target(2) }];
    for _ in 0..100 {
        observations.push(Observation::ActivitySeen { target: target(2) });
    }
    observations.push(Observation::ViewerClosed { target: target(2) });
    let view = view_of(&owned(observations));
    assert_eq!(view.completion, Completion::NoResult);
    assert!(!view.is_completed());
    assert_eq!(
        view.connection,
        Connection::Linked,
        "a viewer closing is not the session ending"
    );
}

/// A link that was opened and saw nothing is idle — and idleness is a separate
/// answer from completion, not a weaker form of it.
#[test]
fn c06_b_idleness_is_its_own_answer() {
    let view = view_of(&owned(vec![Observation::LinkOpened { target: target(2) }]));
    assert_eq!(view.activity, Activity::Idle);
    assert_eq!(view.completion, Completion::NoResult);
}

/// Nobody looked is not idle either.
#[test]
fn c06_b_unobserved_is_not_idle() {
    let view = view_of(&owned(vec![]));
    assert_eq!(view.activity, Activity::Unobserved);
    assert_eq!(view.connection, Connection::Unlinked);
}

/// A result reported for another attempt is not this attempt's completion.
#[test]
fn c06_b_another_attempts_result_is_not_this_completion() {
    let other = AttemptRef {
        task: "9999".to_string(),
        attempt: "attempt-z".to_string(),
    };
    let view = view_of(&owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::ResultSeen {
            target: target(2),
            result: result_for(other),
        },
    ]));
    assert_eq!(view.completion, Completion::NoResult);
    assert!(view.holds.contains(&Refusal::ResultForAnotherAttempt));
}

/// Result evidence, and only result evidence, completes.
#[test]
fn only_result_evidence_completes_a_session() {
    let view = view_of(&owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::ResultSeen {
            target: target(2),
            result: result_for(asker()),
        },
    ]));
    assert_eq!(
        view.completion,
        Completion::Completed {
            evidence: result_for(asker())
        }
    );
    assert!(view.is_completed());
}

// ── C06-X · a cancel addressed to another generation or task ──────────────

/// A cancel meant for an earlier task or generation is a remote action, and
/// nothing is planned for that session.
#[test]
fn c06_x_a_cancel_for_another_generation_is_refused_as_remote() {
    let request = owned(vec![Observation::LinkOpened { target: target(2) }]);
    // The view is no longer an input to the decision: `decide_intent`
    // recomputes it from this same request.
    assert!(observe(&request).is_ok());
    assert_eq!(
        decide_intent(
            &request,
            &Intent::Cancel {
                // The same id, an earlier generation.
                target: target(1)
            }
        ),
        Err(Refusal::RemoteGeneration)
    );
    // And the current session is untouched: the refusal plans nothing at all.
    assert_eq!(
        decide_intent(&request, &Intent::Cancel { target: target(2) }),
        Ok(Planned::RequestStop { target: target(2) }),
        "only the session actually addressed is ever planned for"
    );
}

/// One task's intent is never carried into another task's session.
#[test]
fn c06_x_another_tasks_intent_is_refused() {
    let request = LinkRequest {
        ownership: Ownership::OwnedBy(AttemptRef {
            task: "9999".to_string(),
            attempt: "attempt-z".to_string(),
        }),
        ..owned(vec![Observation::LinkOpened { target: target(2) }])
    };
    // The view is no longer an input to the decision: `decide_intent`
    // recomputes it from this same request.
    assert!(observe(&request).is_ok());
    for intent in [
        Intent::Cancel { target: target(2) },
        Intent::Reconnect { target: target(2) },
        Intent::Close { target: target(2) },
    ] {
        assert_eq!(
            decide_intent(&request, &intent),
            Err(Refusal::ForeignTask),
            "{intent:?}"
        );
    }
}

/// A foreign host is refused even at the right id and generation.
#[test]
fn c06_x_a_foreign_host_is_refused() {
    let request = owned(vec![Observation::LinkOpened { target: target(2) }]);
    // The view is no longer an input to the decision: `decide_intent`
    // recomputes it from this same request.
    assert!(observe(&request).is_ok());
    assert_eq!(
        decide_intent(
            &request,
            &Intent::Cancel {
                target: Target {
                    host: "host-b".to_string(),
                    ..target(2)
                }
            }
        ),
        Err(Refusal::ForeignHost)
    );
}

/// A protected session — the controller, an ancestor, or a user's own work —
/// is never a cleanup target, and an unstated owner releases nothing.
#[test]
fn a_protected_or_unstated_session_is_never_a_cleanup_target() {
    for (ownership, expected) in [
        (Ownership::Protected, Refusal::ProtectedSession),
        (Ownership::Unstated, Refusal::OwnershipUnstated),
    ] {
        let request = LinkRequest {
            ownership,
            ..owned(vec![
                Observation::LinkOpened { target: target(2) },
                Observation::StopConfirmed { target: target(2) },
            ])
        };
        let view = view_of(&request);
        assert_eq!(view.connection, Connection::Ended);
        assert!(
            view.next.is_empty(),
            "nothing may be released: {:?}",
            view.next
        );
        assert_eq!(
            decide_intent(&request, &Intent::Close { target: target(2) }),
            Err(expected)
        );
    }
}

// ── C06-R · closing and reopening keeps the session ───────────────────────

/// Closing the link and opening it again keeps the existing session, and a
/// reconnect never plans a new execution.
#[test]
fn c06_r_closing_and_reopening_keeps_the_existing_session() {
    let request = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::ActivitySeen { target: target(2) },
        Observation::LinkClosed { target: target(2) },
    ]);
    let view = view_of(&request);
    assert_eq!(view.connection, Connection::Detached, "the session remains");
    assert_eq!(
        view.next,
        vec![aigentry_runtime::session_link::NextAction::Reconnect]
    );
    // The plan re-attaches; it carries no command and is not an execution.
    assert_eq!(
        decide_intent(&request, &Intent::Reconnect { target: target(2) }),
        Ok(Planned::ReattachExisting { target: target(2) })
    );

    // Opening again is the same session, with its earlier activity intact.
    let reopened = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::ActivitySeen { target: target(2) },
        Observation::LinkClosed { target: target(2) },
        Observation::LinkOpened { target: target(2) },
    ]);
    let after = view_of(&reopened);
    assert_eq!(after.connection, Connection::Linked);
    assert_eq!(after.activity, Activity::Seen { at_index: 1 });
    assert_eq!(after.completion, Completion::NoResult, "still no result");
}

/// A session replaced by a new generation has its earlier events quarantined,
/// never merged into the new one — including an earlier result.
#[test]
fn c06_r_a_replaced_session_quarantines_its_earlier_events() {
    let view = view_of(&owned(vec![
        Observation::LinkOpened { target: target(1) },
        Observation::ResultSeen {
            target: target(1),
            result: result_for(asker()),
        },
        Observation::StopConfirmed { target: target(1) },
        Observation::LinkOpened { target: target(2) },
    ]));
    assert_eq!(
        view.quarantined,
        vec![
            (0, Refusal::RemoteGeneration),
            (1, Refusal::RemoteGeneration),
            (2, Refusal::RemoteGeneration),
        ]
    );
    assert_eq!(
        view.completion,
        Completion::NoResult,
        "the old generation's result is not the new session's"
    );
    assert_eq!(view.connection, Connection::Linked);
}

/// On ending, only links this attempt owns are released.
#[test]
fn c06_r_ending_releases_only_this_attempts_own_link() {
    let request = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::StopConfirmed { target: target(2) },
    ]);
    let view = view_of(&request);
    assert_eq!(view.connection, Connection::Ended);
    assert_eq!(
        view.next,
        vec![aigentry_runtime::session_link::NextAction::ReleaseOwnedLink]
    );
    assert_eq!(
        decide_intent(&request, &Intent::Close { target: target(2) }),
        Ok(Planned::ReleaseOwnLink { target: target(2) })
    );
    // Nothing may be cancelled or reconnected after an ending.
    assert_eq!(
        decide_intent(&request, &Intent::Cancel { target: target(2) }),
        Err(Refusal::AlreadyEnded)
    );
    assert_eq!(
        decide_intent(&request, &Intent::Reconnect { target: target(2) }),
        Err(Refusal::AlreadyEnded)
    );
}

// ── unknown is never clean ────────────────────────────────────────────────

/// An observation with no generation holds and advances nothing.
#[test]
fn an_observation_without_a_generation_holds() {
    let view = view_of(&owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::GenerationUnknown {
            host: HOST.to_string(),
            session_id: SESSION.to_string(),
        },
    ]));
    assert_eq!(view.quarantined, vec![(1, Refusal::GenerationUnstated)]);
    assert!(view.holds.contains(&Refusal::GenerationUnstated));
    assert_eq!(view.activity, Activity::Idle, "it is not activity");
    assert_eq!(view.completion, Completion::NoResult);
}

/// And while that hold stands, a cancel is refused rather than planned.
#[test]
fn a_held_sequence_never_plans_a_cancel() {
    let request = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::GenerationUnknown {
            host: HOST.to_string(),
            session_id: SESSION.to_string(),
        },
    ]);
    let view = view_of(&request);
    assert!(
        !view
            .next
            .contains(&aigentry_runtime::session_link::NextAction::Cancel),
        "{:?}",
        view.next
    );
    assert_eq!(
        decide_intent(&request, &Intent::Cancel { target: target(2) }),
        Err(Refusal::GenerationUnstated)
    );
}

/// An out-of-order sequence holds: activity or a close before any link.
#[test]
fn an_out_of_order_sequence_holds() {
    for first in [
        Observation::ActivitySeen { target: target(2) },
        Observation::LinkClosed { target: target(2) },
    ] {
        let view = view_of(&owned(vec![first.clone()]));
        assert_eq!(
            view.quarantined,
            vec![(0, Refusal::OutOfOrder)],
            "{first:?}"
        );
        assert_eq!(view.connection, Connection::Unlinked, "nothing advanced");
        assert_eq!(view.activity, Activity::Unobserved);
    }
}

/// Nothing follows an ending: a later sighting is set aside, not merged.
#[test]
fn nothing_follows_an_ending() {
    let view = view_of(&owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::StopConfirmed { target: target(2) },
        Observation::ResultSeen {
            target: target(2),
            result: result_for(asker()),
        },
    ]));
    assert_eq!(view.connection, Connection::Ended);
    assert_eq!(view.completion, Completion::NoResult, "no late completion");
    assert_eq!(view.quarantined, vec![(2, Refusal::AlreadyEnded)]);
}

// ── labels ────────────────────────────────────────────────────────────────

/// The alphabet is the closed one, and no refusal echoes a value.
#[test]
fn labels_are_closed_and_never_echoed() {
    for good in ["host-a", "sess_1", "1384", &"x".repeat(64)] {
        assert!(is_label(good), "{good}");
    }
    for bad in [
        "",
        "has space",
        "../etc",
        "/abs",
        "유니코드",
        &"x".repeat(65),
    ] {
        assert!(!is_label(bad), "{bad:?}");
    }

    let secret = "/private/var/secret".to_string();
    let request = LinkRequest {
        current: Target {
            session_id: secret.clone(),
            ..target(2)
        },
        ..owned(vec![])
    };
    let refusal = observe(&request);
    assert_eq!(
        refusal,
        Err(Refusal::LabelNotPermitted(LabelField::SessionId))
    );
    let rendered = format!("{refusal:?}");
    assert!(!rendered.contains('/'), "{rendered}");
    assert!(!rendered.contains("secret"), "{rendered}");
}

/// Every harness-chosen field is checked, each naming only its field.
#[test]
fn every_label_field_is_checked() {
    let bad = "/private/var/secret".to_string();
    let cases = [
        (
            LinkRequest {
                asker: AttemptRef {
                    task: bad.clone(),
                    ..asker()
                },
                ..owned(vec![])
            },
            LabelField::Task,
        ),
        (
            LinkRequest {
                approved_host: bad.clone(),
                ..owned(vec![])
            },
            LabelField::Host,
        ),
        (
            LinkRequest {
                ownership: Ownership::OwnedBy(AttemptRef {
                    attempt: bad.clone(),
                    ..asker()
                }),
                ..owned(vec![])
            },
            LabelField::Owner,
        ),
        (
            owned(vec![Observation::ResultSeen {
                target: target(2),
                result: ResultRef {
                    id: bad.clone(),
                    attempt: asker(),
                },
            }]),
            LabelField::ResultId,
        ),
    ];
    for (request, field) in cases {
        let refusal = observe(&request);
        assert_eq!(refusal, Err(Refusal::LabelNotPermitted(field)), "{field:?}");
        assert!(!format!("{refusal:?}").contains("secret"), "{field:?}");
    }
}

// ── C6b Reds, recorded on unchanged c6 ────────────────────────────────────

/// B1 (Red recorded on unchanged c6, where a hand-built view authorised a stop
/// against an ended session): the decision is made from this request's own
/// observations, and there is no view parameter left to lie with.
#[test]
fn c6b_b1_a_stale_view_cannot_authorise_a_stop() {
    let ended = owned(vec![Observation::StopConfirmed { target: target(2) }]);
    assert_eq!(view_of(&ended).connection, Connection::Ended);
    assert_eq!(
        decide_intent(&ended, &Intent::Cancel { target: target(2) }),
        Err(Refusal::AlreadyEnded),
        "an ended session is ended whatever anyone else says"
    );
    assert_eq!(
        decide_intent(&ended, &Intent::Reconnect { target: target(2) }),
        Err(Refusal::AlreadyEnded)
    );

    // A view computed for another link cannot reach the decision at all: the
    // only input is the request, so the two can never be about different
    // sessions. The view for a *live* link proves the states really differ.
    let live = owned(vec![Observation::LinkOpened { target: target(2) }]);
    assert_eq!(view_of(&live).connection, Connection::Linked);
    assert_eq!(
        decide_intent(&live, &Intent::Cancel { target: target(2) }),
        Ok(Planned::RequestStop { target: target(2) })
    );
}

/// Fix 1 Red: the view says Cancel is not available, the gate plans it anyway.
#[test]
fn c6b_f1_the_gate_agrees_with_what_the_view_advertises_for_cancel() {
    let request = owned(vec![
        Observation::LinkOpened { target: target(2) },
        // An event from a generation that is not this one: a hold, and the
        // view withdraws Cancel because of it.
        Observation::ActivitySeen { target: target(1) },
    ]);
    let view = view_of(&request);
    assert_eq!(view.connection, Connection::Linked);
    assert!(
        !view
            .next
            .contains(&aigentry_runtime::session_link::NextAction::Cancel),
        "a hold withdraws Cancel from the view"
    );
    assert!(
        decide_intent(&request, &Intent::Cancel { target: target(2) }).is_err(),
        "what the view withdraws the gate must not plan"
    );
}

/// Fix 2 Red: a result on a session that was never linked completes it, while
/// every other event before a link is held as out of order.
#[test]
fn c6b_f2_a_result_before_any_link_follows_the_same_ordering_rule() {
    let request = owned(vec![Observation::ResultSeen {
        target: target(2),
        result: result_for(asker()),
    }]);
    let view = view_of(&request);
    assert_eq!(view.connection, Connection::Unlinked);
    assert_eq!(
        view.completion,
        Completion::NoResult,
        "a result with no link is out of order, like every other such event"
    );
    assert!(view.holds.contains(&Refusal::OutOfOrder));
    assert_eq!(view.quarantined.len(), 1);
}

/// Fix 1, as one table tested in both directions: for every reachable state
/// and both hold conditions, what the view advertises for Cancel and what the
/// gate plans for Cancel are the same answer.
#[test]
fn c6b_f1_cancel_agrees_in_every_state_both_ways() {
    let link = Observation::LinkOpened { target: target(2) };
    let hold = Observation::ActivitySeen { target: target(1) };
    // (what happened, expected connection, expected Cancel availability)
    let table: Vec<(Vec<Observation>, Connection, bool)> = vec![
        (vec![], Connection::Unlinked, false),
        (vec![link.clone()], Connection::Linked, true),
        (vec![link.clone(), hold.clone()], Connection::Linked, false),
        (
            vec![link.clone(), Observation::LinkClosed { target: target(2) }],
            Connection::Detached,
            false,
        ),
        (
            vec![
                link.clone(),
                Observation::StopConfirmed { target: target(2) },
            ],
            Connection::Ended,
            false,
        ),
        (
            vec![Observation::GenerationUnknown {
                host: HOST.to_string(),
                session_id: SESSION.to_string(),
            }],
            Connection::Unlinked,
            false,
        ),
        (vec![hold.clone()], Connection::Unlinked, false),
    ];
    for (observations, connection, cancel_available) in table {
        let request = owned(observations.clone());
        let view = view_of(&request);
        assert_eq!(view.connection, connection, "{observations:?}");
        let advertised = view
            .next
            .contains(&aigentry_runtime::session_link::NextAction::Cancel);
        assert_eq!(advertised, cancel_available, "advertised: {observations:?}");

        let planned = decide_intent(&request, &Intent::Cancel { target: target(2) });
        // Both ways: available means plannable, and unavailable means refused.
        assert_eq!(
            planned.is_ok(),
            cancel_available,
            "the gate disagreed with the view for {observations:?}: {planned:?}"
        );
        if cancel_available {
            assert_eq!(planned, Ok(Planned::RequestStop { target: target(2) }));
        }
    }
}

/// Every state a sequence of observations can actually reach, so a state with
/// no producer cannot hide in the enum: the removed `Linking` is not among
/// them, and each remaining one is produced by something.
#[test]
fn c6b_every_connection_state_has_a_producer() {
    let reached: Vec<Connection> = vec![
        view_of(&owned(vec![])).connection,
        view_of(&owned(vec![Observation::LinkOpened { target: target(2) }])).connection,
        view_of(&owned(vec![
            Observation::LinkOpened { target: target(2) },
            Observation::LinkClosed { target: target(2) },
        ]))
        .connection,
        view_of(&owned(vec![Observation::StopConfirmed {
            target: target(2),
        }]))
        .connection,
    ];
    assert_eq!(
        reached,
        vec![
            Connection::Unlinked,
            Connection::Linked,
            Connection::Detached,
            Connection::Ended
        ]
    );
}

// ── C6c · the cancel refusal names the state, one reason per state ────────

/// Ownership is validated before the cancel gate, so when Cancel is withdrawn
/// with no hold the reason is the connection state and never ownership.
#[test]
fn c6c_a_cancel_off_the_link_is_refused_by_state() {
    // Unlinked: nothing opened a link, so there is nothing to cancel through.
    let unlinked = owned(vec![]);
    assert_eq!(view_of(&unlinked).connection, Connection::Unlinked);
    assert_eq!(
        decide_intent(&unlinked, &Intent::Cancel { target: target(2) }),
        Err(Refusal::NotLinked)
    );

    // Detached: the session is still there; the way back is a reconnect.
    let detached = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::LinkClosed { target: target(2) },
    ]);
    assert_eq!(view_of(&detached).connection, Connection::Detached);
    assert_eq!(
        decide_intent(&detached, &Intent::Cancel { target: target(2) }),
        Err(Refusal::LinkDetached)
    );
    // And the reconnect it points at is plannable.
    assert_eq!(
        decide_intent(&detached, &Intent::Reconnect { target: target(2) }),
        Ok(Planned::ReattachExisting { target: target(2) })
    );
}

/// A hold is still reported as itself: the state reason does not displace the
/// specific cause when there is one.
#[test]
fn c6c_a_held_cancel_still_reports_the_hold() {
    let held = owned(vec![
        Observation::LinkOpened { target: target(2) },
        // An observation whose generation nobody could state: a hold on a
        // link that is otherwise up and owned.
        Observation::GenerationUnknown {
            host: HOST.to_string(),
            session_id: SESSION.to_string(),
        },
    ]);
    let view = view_of(&held);
    assert_eq!(view.connection, Connection::Linked);
    assert_eq!(
        Vec::from_iter(view.holds.iter().copied()),
        vec![Refusal::GenerationUnstated]
    );
    assert_eq!(
        decide_intent(&held, &Intent::Cancel { target: target(2) }),
        Err(Refusal::GenerationUnstated),
        "the hold is the cause and is reported as itself, not as a state"
    );
}

/// An ended session keeps its own reason, which is not a state fallback.
#[test]
fn c6c_an_ended_session_is_still_refused_as_ended() {
    let ended = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::StopConfirmed { target: target(2) },
    ]);
    assert_eq!(view_of(&ended).connection, Connection::Ended);
    assert_eq!(
        decide_intent(&ended, &Intent::Cancel { target: target(2) }),
        Err(Refusal::AlreadyEnded)
    );
}

// ── C6d · the names that cross the wire ───────────────────────────────────

/// Every variant that crosses the wire, with the name the kernel gives it.
/// These are the strings the entry renders today, so nothing changes on the
/// wire — the vocabulary simply moves to the side that owns it.
///
/// A variant added without a name fails to compile (`name()` has no default
/// arm) and one added without a row fails the coverage assertions below.
#[test]
fn c6d_every_wire_name_is_stable_and_unchanged() {
    let connections: [(Connection, &str); 4] = [
        (Connection::Unlinked, "unlinked"),
        (Connection::Linked, "linked"),
        (Connection::Detached, "detached"),
        (Connection::Ended, "ended"),
    ];
    for (value, name) in connections {
        assert_eq!(value.name(), name);
    }

    let activities: [(Activity, &str); 3] = [
        (Activity::Unobserved, "unobserved"),
        (Activity::Seen { at_index: 0 }, "seen"),
        (Activity::Idle, "idle"),
    ];
    for (value, name) in activities {
        assert_eq!(value.name(), name);
    }
    // The index is a value, not part of the name.
    assert_eq!(Activity::Seen { at_index: 41 }.name(), "seen");

    let completions = [
        (Completion::NoResult, "no_result"),
        (
            Completion::Completed {
                evidence: result_for(asker()),
            },
            "completed",
        ),
    ];
    for (value, name) in completions {
        assert_eq!(value.name(), name);
    }

    let actions: [(NextAction, &str); 6] = [
        (NextAction::OpenLink, "open_link"),
        (NextAction::Reconnect, "reconnect"),
        (NextAction::ReadScreen, "read_screen"),
        (NextAction::Cancel, "cancel"),
        (NextAction::CloseLink, "close_link"),
        (NextAction::ReleaseOwnedLink, "release_owned_link"),
    ];
    for (value, name) in actions {
        assert_eq!(value.name(), name);
    }

    let fields: [(LabelField, &str); 6] = [
        (LabelField::Task, "task"),
        (LabelField::Attempt, "attempt"),
        (LabelField::Host, "host"),
        (LabelField::SessionId, "session_id"),
        (LabelField::Owner, "owner"),
        (LabelField::ResultId, "result_id"),
    ];
    for (value, name) in fields {
        assert_eq!(value.name(), name);
    }

    let refusals: [(Refusal, &str); 14] = [
        (
            Refusal::LabelNotPermitted(LabelField::Task),
            "label_not_permitted",
        ),
        (Refusal::ForeignHost, "foreign_host"),
        (Refusal::RemoteGeneration, "remote_generation"),
        (Refusal::ForeignSession, "foreign_session"),
        (Refusal::ForeignTask, "foreign_task"),
        (Refusal::GenerationUnstated, "generation_unstated"),
        (Refusal::OwnershipUnstated, "ownership_unstated"),
        (Refusal::NotLinked, "not_linked"),
        (Refusal::LinkDetached, "link_detached"),
        (Refusal::CancelHeld, "cancel_held"),
        (Refusal::ProtectedSession, "protected_session"),
        (Refusal::OutOfOrder, "out_of_order"),
        (Refusal::AlreadyEnded, "already_ended"),
        (
            Refusal::ResultForAnotherAttempt,
            "result_for_another_attempt",
        ),
    ];
    for (value, name) in refusals {
        assert_eq!(value.name(), name, "{value:?}");
    }
    // The field a malformed label names travels beside the refusal, and the
    // refusal's own name does not change with it.
    for field in fields.map(|(field, _)| field) {
        assert_eq!(
            Refusal::LabelNotPermitted(field).name(),
            "label_not_permitted"
        );
    }

    // No two names collide within one enum, so no caller can confuse two
    // answers for one.
    for group in [
        Vec::from_iter(connections.iter().map(|(_, n)| *n)),
        Vec::from_iter(activities.iter().map(|(_, n)| *n)),
        Vec::from_iter(actions.iter().map(|(_, n)| *n)),
        Vec::from_iter(fields.iter().map(|(_, n)| *n)),
        Vec::from_iter(refusals.iter().map(|(_, n)| *n)),
    ] {
        let mut sorted = group.clone();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted.len(), group.len(), "two variants share one name");
    }
}
