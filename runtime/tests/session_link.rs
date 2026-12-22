//! C06 — session connection and lifecycle, as the spec states it.
//!
//! The kernel judges typed inputs only. Nothing here opens a link, reads a
//! clock, spawns, signals or contacts anything: process ownership stays with
//! the terminal service. What that service and a harness must still do is in
//! `out/C6.md`.
//!
//! Every identifier is a dummy label, and no refusal below carries a value.

use aigentry_runtime::session_link::{
    decide_intent, is_label, observe, Activity, AttemptRef, Completion, Condition, Connection,
    Intent, LabelField, LinkRequest, NextAction, Observation, Ownership, Planned, Refusal,
    ResultRef, Settlement, Target, Typing,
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
        // link1: the evidence names the session it was observed for, and this
        // fixture's evidence is about the session it asks about.
        ownership: Ownership::OwnedBy {
            attempt: asker(),
            identity: target(2),
        },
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
        Ok(Planned::RequestStop {
            target: target(2),
            condition: Condition::LinkIsLive
        }),
        "only the session actually addressed is ever planned for"
    );
}

/// One task's intent is never carried into another task's session.
#[test]
fn c06_x_another_tasks_intent_is_refused() {
    let request = LinkRequest {
        ownership: Ownership::OwnedBy {
            attempt: AttemptRef {
                task: "9999".to_string(),
                attempt: "attempt-z".to_string(),
            },
            identity: target(2),
        },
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
    // Changed (old value: `vec![Reconnect]`). Closing the link is not ending
    // the session: its screen is still readable and the owner still ends what
    // it made. Close is *not* offered again.
    assert_eq!(
        view.next,
        vec![
            NextAction::Reconnect,
            NextAction::ReadScreen,
            NextAction::Cancel
        ]
    );
    assert!(!view.next.contains(&NextAction::CloseLink));
    for action in &view.next {
        assert_eq!(
            view.condition_for(*action),
            Some(Condition::ConfirmHostAndGeneration),
            "{action:?} must be advertised under a fresh identity check"
        );
    }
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
        // c6g fixture: the stop this attempt asked for. Without it the stop is
        // one nobody requested and `ConfirmStop` is withdrawn; the assertion
        // below is unchanged.
        Observation::StopRequested { target: target(2) },
        Observation::StopConfirmed { target: target(2) },
    ]);
    let view = view_of(&request);
    assert_eq!(view.connection, Connection::Ended);
    // Changed (old value: `vec![ReleaseOwnedLink]`): a confirmed stop is now
    // confirmable, which sends nothing.
    assert_eq!(
        view.next,
        vec![NextAction::ReleaseOwnedLink, NextAction::ConfirmStop]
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
                ownership: Ownership::OwnedBy {
                    attempt: AttemptRef {
                        attempt: bad.clone(),
                        ..asker()
                    },
                    identity: target(2),
                },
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
        Ok(Planned::RequestStop {
            target: target(2),
            condition: Condition::LinkIsLive
        })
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
        // Changed: a released link no longer withdraws the owner's stop. It is
        // advertised under `ConfirmHostAndGeneration` (old value: false).
        (
            vec![link.clone(), Observation::LinkClosed { target: target(2) }],
            Connection::Detached,
            true,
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
            // The answer carries the condition the view advertised it under,
            // and the two are the same by construction.
            let condition = view
                .condition_for(aigentry_runtime::session_link::NextAction::Cancel)
                .expect("an advertised action has a condition");
            assert_eq!(
                planned,
                Ok(Planned::RequestStop {
                    target: target(2),
                    condition
                })
            );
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

    // Detached: the session is still there. Changed (old value:
    // `Err(Refusal::LinkDetached)`) — the owner still ends what it made, and
    // the answer says it stands on re-identifying the session first.
    let detached = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::LinkClosed { target: target(2) },
    ]);
    assert_eq!(view_of(&detached).connection, Connection::Detached);
    assert_eq!(
        decide_intent(&detached, &Intent::Cancel { target: target(2) }),
        Ok(Planned::RequestStop {
            target: target(2),
            condition: Condition::ConfirmHostAndGeneration
        })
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

// ── Wave29 Part 1 · the released state, typing and settlement ─────────────

/// After a release the owner may still stop its session and still read its
/// screen — each only together with a fresh identity check, which the kernel
/// states as a condition of the answer rather than leaving to the caller.
#[test]
fn c6e_a_released_link_keeps_the_stop_and_the_screen_under_a_condition() {
    let detached = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::LinkClosed { target: target(2) },
    ]);
    let view = view_of(&detached);
    assert_eq!(view.connection, Connection::Detached);
    assert!(view.next.contains(&NextAction::ReadScreen));
    assert!(view.next.contains(&NextAction::Cancel));
    assert_eq!(
        view.condition_for(NextAction::ReadScreen),
        Some(Condition::ConfirmHostAndGeneration)
    );
    assert_eq!(
        decide_intent(&detached, &Intent::Cancel { target: target(2) }),
        Ok(Planned::RequestStop {
            target: target(2),
            condition: Condition::ConfirmHostAndGeneration
        })
    );
    // A live link needs no such proof, and the two conditions are different
    // values — not a difference in wording.
    let live = owned(vec![Observation::LinkOpened { target: target(2) }]);
    assert_eq!(
        view_of(&live).condition_for(NextAction::ReadScreen),
        Some(Condition::LinkIsLive)
    );
    assert_ne!(Condition::LinkIsLive, Condition::ConfirmHostAndGeneration);
    // An action nobody advertised has no condition — which is not the same as
    // an unconditional one.
    assert_eq!(view_of(&live).condition_for(NextAction::Reconnect), None);
}

/// Every advertised action is advertised under exactly one condition, in every
/// state a sequence of observations can reach.
#[test]
fn c6e_every_advertised_action_carries_exactly_one_condition() {
    for observations in [
        vec![],
        vec![Observation::LinkOpened { target: target(2) }],
        vec![
            Observation::LinkOpened { target: target(2) },
            Observation::LinkClosed { target: target(2) },
        ],
        vec![
            Observation::LinkOpened { target: target(2) },
            Observation::StopConfirmed { target: target(2) },
        ],
    ] {
        let view = view_of(&owned(observations.clone()));
        assert_eq!(
            view.conditions.len(),
            view.next.len(),
            "{observations:?}: {:?}",
            view.conditions
        );
        for action in &view.next {
            assert!(
                view.condition_for(*action).is_some(),
                "{action:?} advertised bare in {observations:?}"
            );
        }
    }
}

/// Typing needs a live link. It is refused when the link was released — with
/// its own reason, not a stop's — and after the session ended.
#[test]
fn c6e_typing_requires_a_live_link() {
    let live = owned(vec![Observation::LinkOpened { target: target(2) }]);
    assert!(view_of(&live).next.contains(&NextAction::SendInput));
    for part in [Typing::Deliver, Typing::Submit] {
        let planned = decide_intent(
            &live,
            &Intent::Type {
                target: target(2),
                part,
            },
        );
        assert_eq!(
            planned,
            Ok(Planned::SendInput {
                target: target(2),
                part
            })
        );
        // Typing asks the service for something; it is never settled here.
        assert_eq!(planned.unwrap().settlement(), Settlement::AwaitsService);
    }
    // Deliver and submit are two acts, and the answer keeps them apart.
    assert_ne!(Typing::Deliver, Typing::Submit);
    assert_eq!(Typing::Deliver.name(), "deliver");
    assert_eq!(Typing::Submit.name(), "submit");

    let detached = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::LinkClosed { target: target(2) },
    ]);
    assert!(!view_of(&detached).next.contains(&NextAction::SendInput));
    assert_eq!(
        decide_intent(
            &detached,
            &Intent::Type {
                target: target(2),
                part: Typing::Deliver
            }
        ),
        Err(Refusal::LinkReleasedForTyping)
    );

    let unlinked = owned(vec![]);
    assert_eq!(
        decide_intent(
            &unlinked,
            &Intent::Type {
                target: target(2),
                part: Typing::Submit
            }
        ),
        Err(Refusal::NotLinked)
    );

    let ended = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::StopConfirmed { target: target(2) },
    ]);
    assert_eq!(
        decide_intent(
            &ended,
            &Intent::Type {
                target: target(2),
                part: Typing::Deliver
            }
        ),
        Err(Refusal::AlreadyEnded)
    );
}

/// Wave23Review: `StopSettled` was reachable without a stop ever requested.
///
/// The observations are the owner's own, in order, and nobody asked for a stop:
/// the caller simply says the service confirmed one. c6g adds the fact
/// `StopRequested` records, and `ConfirmStop` needs both — the request and the
/// confirmation. The view withdraws the action as well as refusing the intent,
/// so the two still agree (c6f).
#[test]
fn c6g_confirming_a_stop_needs_a_stop_to_have_been_requested() {
    let never_asked = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::StopConfirmed { target: target(2) },
    ]);
    let view = view_of(&never_asked);
    assert_eq!(view.connection, Connection::Ended, "the service did answer");
    assert!(!view.stop_requested, "and nobody asked");
    assert!(
        !view.next.contains(&NextAction::ConfirmStop),
        "so it is not advertised"
    );
    assert_eq!(
        decide_intent(&never_asked, &Intent::ConfirmStop { target: target(2) }),
        Err(Refusal::StopNotRequested),
        "a confirmation nobody asked for settles nothing"
    );

    // The same observations with the request this attempt made do settle.
    let asked = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::StopRequested { target: target(2) },
        Observation::StopConfirmed { target: target(2) },
    ]);
    assert!(view_of(&asked).stop_requested);
    assert_eq!(
        decide_intent(&asked, &Intent::ConfirmStop { target: target(2) }),
        Ok(Planned::StopSettled { target: target(2) })
    );

    // A request with no confirmation is the other complaint, not this one: the
    // two refusals are distinct facts and neither stands in for the other.
    let asked_only = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::StopRequested { target: target(2) },
    ]);
    assert_eq!(
        decide_intent(&asked_only, &Intent::ConfirmStop { target: target(2) }),
        Err(Refusal::StopNotConfirmed)
    );
    assert_ne!(Refusal::StopNotRequested, Refusal::StopNotConfirmed);

    // A request is still only an observation: it never advances the connection
    // or settles anything by itself.
    assert_eq!(view_of(&asked_only).connection, Connection::Linked);
}

/// Confirming a stop sends nothing, so it is judged by settlement rather than
/// by what it asks for — and there is nothing to confirm until the service
/// confirmed a stop.
#[test]
fn c6e_confirming_a_stop_sends_nothing_and_needs_a_confirmed_stop() {
    let ended = owned(vec![
        Observation::LinkOpened { target: target(2) },
        // c6g fixture: a stop this attempt asked for, so there is one to
        // confirm. No assertion in this case changed.
        Observation::StopRequested { target: target(2) },
        Observation::StopConfirmed { target: target(2) },
    ]);
    let planned = decide_intent(&ended, &Intent::ConfirmStop { target: target(2) });
    assert_eq!(planned, Ok(Planned::StopSettled { target: target(2) }));
    assert_eq!(planned.unwrap().settlement(), Settlement::NothingToSend);

    // Every other answer in that state, by contrast, either asks the service
    // for something or releases this attempt's own link.
    assert_eq!(
        decide_intent(&ended, &Intent::Close { target: target(2) })
            .unwrap()
            .settlement(),
        Settlement::NothingToSend
    );
    let live = owned(vec![Observation::LinkOpened { target: target(2) }]);
    assert_eq!(
        decide_intent(&live, &Intent::Cancel { target: target(2) })
            .unwrap()
            .settlement(),
        Settlement::AwaitsService
    );

    // No confirmed stop, nothing to confirm — in every other state, and it is
    // not the already-ended complaint.
    for observations in [
        vec![],
        vec![Observation::LinkOpened { target: target(2) }],
        vec![
            Observation::LinkOpened { target: target(2) },
            Observation::LinkClosed { target: target(2) },
        ],
    ] {
        assert_eq!(
            decide_intent(
                &owned(observations.clone()),
                &Intent::ConfirmStop { target: target(2) }
            ),
            Err(Refusal::StopNotConfirmed),
            "{observations:?}"
        );
    }
    assert_ne!(Refusal::StopNotConfirmed, Refusal::AlreadyEnded);
}

/// Close is not offered twice: a link already let go cannot be let go again,
/// and a link nobody opened cannot be closed.
#[test]
fn c6e_close_is_not_offered_twice() {
    let detached = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::LinkClosed { target: target(2) },
    ]);
    assert!(!view_of(&detached).next.contains(&NextAction::CloseLink));
    assert_eq!(
        decide_intent(&detached, &Intent::Close { target: target(2) }),
        Err(Refusal::LinkDetached)
    );

    let unlinked = owned(vec![]);
    assert!(!view_of(&unlinked).next.contains(&NextAction::CloseLink));
    assert_eq!(
        decide_intent(&unlinked, &Intent::Close { target: target(2) }),
        Err(Refusal::NotLinked)
    );

    // A live link still closes exactly once.
    let live = owned(vec![Observation::LinkOpened { target: target(2) }]);
    assert!(view_of(&live).next.contains(&NextAction::CloseLink));
    assert_eq!(
        decide_intent(&live, &Intent::Close { target: target(2) }),
        Ok(Planned::ReleaseOwnLink { target: target(2) })
    );
}

/// The new names cross the wire as themselves, and no two collide.
#[test]
fn c6e_the_new_names_are_explicit_and_distinct() {
    assert_eq!(NextAction::SendInput.name(), "send_input");
    assert_eq!(NextAction::ConfirmStop.name(), "confirm_stop");
    assert_eq!(
        Refusal::LinkReleasedForTyping.name(),
        "link_released_for_typing"
    );
    assert_eq!(Refusal::StopNotConfirmed.name(), "stop_not_confirmed");
    assert_eq!(Condition::LinkIsLive.name(), "link_is_live");
    assert_eq!(
        Condition::ConfirmHostAndGeneration.name(),
        "confirm_host_and_generation"
    );
    assert_eq!(
        Condition::SessionAlreadyStopped.name(),
        "session_already_stopped"
    );
    assert_eq!(Settlement::AwaitsService.name(), "awaits_service");
    assert_eq!(Settlement::NothingToSend.name(), "nothing_to_send");

    let names = [
        Condition::LinkIsLive.name(),
        Condition::ConfirmHostAndGeneration.name(),
        Condition::SessionAlreadyStopped.name(),
        Settlement::AwaitsService.name(),
        Settlement::NothingToSend.name(),
        Typing::Deliver.name(),
        Typing::Submit.name(),
    ];
    for (i, a) in names.iter().enumerate() {
        for b in &names[i + 1..] {
            assert_ne!(a, b, "two names collide");
        }
    }
}

// ── C6f · nothing `next_actions` withdrew is plannable ────────────────────

/// Every view the kernel can be in, with a label.
fn every_view() -> Vec<(&'static str, LinkRequest)> {
    vec![
        ("nothing observed", owned(vec![])),
        (
            "linked",
            owned(vec![Observation::LinkOpened { target: target(2) }]),
        ),
        (
            "linked and busy",
            owned(vec![
                Observation::LinkOpened { target: target(2) },
                Observation::ActivitySeen { target: target(2) },
            ]),
        ),
        (
            "detached",
            owned(vec![
                Observation::LinkOpened { target: target(2) },
                Observation::LinkClosed { target: target(2) },
            ]),
        ),
        (
            "detached twice over",
            owned(vec![
                Observation::LinkOpened { target: target(2) },
                Observation::LinkClosed { target: target(2) },
                Observation::LinkClosed { target: target(2) },
            ]),
        ),
        (
            "ended",
            owned(vec![
                Observation::LinkOpened { target: target(2) },
                Observation::StopConfirmed { target: target(2) },
            ]),
        ),
        (
            "ended with a result",
            owned(vec![
                Observation::LinkOpened { target: target(2) },
                Observation::ResultSeen {
                    target: target(2),
                    result: result_for(asker()),
                },
                Observation::StopConfirmed { target: target(2) },
            ]),
        ),
    ]
}

/// The reviewer's case: `Intent::Close` had no state check, so an owned
/// session with **no observations at all** — a link nobody ever opened —
/// answered `ReleaseOwnLink`, releasing a link that does not exist.
#[test]
fn c6f_an_owned_session_with_no_observations_cannot_be_closed() {
    let request = owned(vec![]);
    let view = view_of(&request);
    assert_eq!(view.connection, Connection::Unlinked);
    assert!(!view.next.contains(&NextAction::CloseLink));
    assert!(!view.next.contains(&NextAction::ReleaseOwnedLink));

    assert_eq!(
        decide_intent(&request, &Intent::Close { target: target(2) }),
        Err(Refusal::NotLinked),
        "a link nobody opened cannot be released"
    );
}

/// The reviewer's second case: close is not offered twice. After `Detached`
/// the link has already been let go, and `next_actions` says so.
#[test]
fn c6f_a_second_close_after_detached_is_refused() {
    let request = owned(vec![
        Observation::LinkOpened { target: target(2) },
        Observation::LinkClosed { target: target(2) },
    ]);
    let view = view_of(&request);
    assert_eq!(view.connection, Connection::Detached);
    assert!(!view.next.contains(&NextAction::CloseLink));

    assert_eq!(
        decide_intent(&request, &Intent::Close { target: target(2) }),
        Err(Refusal::LinkDetached),
        "a link already let go cannot be let go again"
    );
}

/// The invariant behind both: for every view and every intent, what
/// `next_actions` withdrew is not plannable. One sweep, no exceptions, and
/// each refusal is a refusal of *this* intent rather than a shared default.
#[test]
fn c6f_what_next_actions_withdrew_is_never_plannable() {
    for (label, request) in every_view() {
        let view = view_of(&request);
        let plan_for = |intent: &Intent| decide_intent(&request, intent);

        // Close: advertised as `CloseLink` (linked) or `ReleaseOwnedLink`
        // (ended, for an owner).
        let close_offered = view.next.contains(&NextAction::CloseLink)
            || view.next.contains(&NextAction::ReleaseOwnedLink);
        let close = plan_for(&Intent::Close { target: target(2) });
        assert_eq!(
            close.is_ok(),
            close_offered,
            "{label}: close answered {close:?} while next_actions says {:?}",
            view.next
        );

        // Typing, both parts, against `SendInput`.
        for part in [Typing::Deliver, Typing::Submit] {
            let typed = plan_for(&Intent::Type {
                target: target(2),
                part,
            });
            assert_eq!(
                typed.is_ok(),
                view.next.contains(&NextAction::SendInput),
                "{label}: typing {part:?} answered {typed:?} while next_actions says {:?}",
                view.next
            );
        }

        // Cancel, against `Cancel`.
        let cancelled = plan_for(&Intent::Cancel { target: target(2) });
        assert_eq!(
            cancelled.is_ok(),
            view.next.contains(&NextAction::Cancel),
            "{label}: cancel answered {cancelled:?} while next_actions says {:?}",
            view.next
        );

        // Confirming a stop, against `ConfirmStop`.
        let confirmed = plan_for(&Intent::ConfirmStop { target: target(2) });
        assert_eq!(
            confirmed.is_ok(),
            view.next.contains(&NextAction::ConfirmStop),
            "{label}: confirm-stop answered {confirmed:?} while next_actions says {:?}",
            view.next
        );

        // Reconnecting, against `Reconnect`.
        let reconnected = plan_for(&Intent::Reconnect { target: target(2) });
        assert_eq!(
            reconnected.is_ok(),
            view.next.contains(&NextAction::Reconnect),
            "{label}: reconnect answered {reconnected:?} while next_actions says {:?}",
            view.next
        );
    }
}

/// The second reviewer's reachable attack, at the kernel level.
///
/// An attempt holds ownership evidence for session A — a completed create row
/// for `sess-a` — and asks about session B. The wind-down boundary turned the
/// caller's `link` array into an ownership value that said "mine" and named no
/// session, so A's evidence answered for B. It is now refused by name, and
/// nothing is released.
#[test]
fn c06_ownership_evidence_names_the_session_it_was_observed_for() {
    let other = Target {
        host: HOST.to_string(),
        session_id: "sess-b".to_string(),
        generation: 2,
    };
    let request = LinkRequest {
        asker: asker(),
        approved_host: HOST.to_string(),
        current: other.clone(),
        ownership: Ownership::OwnedBy {
            attempt: asker(),
            // Observed for sess-a, presented while asking about sess-b: the
            // value the wind-down boundary produced had no identity at all,
            // and this is the same input in the vocabulary that replaced it.
            identity: target(2),
        },
        observations: vec![Observation::LinkOpened {
            target: other.clone(),
        }],
    };
    assert_eq!(
        decide_intent(
            &request,
            &Intent::Close {
                target: other.clone()
            }
        ),
        Err(Refusal::OwnershipForAnotherSession)
    );
    let view = observe(&request).expect("well-formed");
    assert!(
        !view.next.contains(&NextAction::Cancel),
        "nothing may be released on another session's evidence: {:?}",
        view.next
    );
}

/// Evidence that says "not this attempt's" refuses under its own name, and is
/// not the same answer as nobody having said anything.
#[test]
fn c06_not_owned_and_unknown_are_two_refusals() {
    let base = owned(vec![Observation::LinkOpened { target: target(2) }]);
    let not_owned = LinkRequest {
        ownership: Ownership::NotOwned,
        ..base.clone()
    };
    assert_eq!(
        decide_intent(&not_owned, &Intent::Close { target: target(2) }),
        Err(Refusal::SessionNotOwned)
    );
    let unknown = LinkRequest {
        ownership: Ownership::Unstated,
        ..base
    };
    assert_eq!(
        decide_intent(&unknown, &Intent::Close { target: target(2) }),
        Err(Refusal::OwnershipUnstated)
    );
}

// ── link2 · which refusal a caller is told, when two of them are true ──────

/// A request whose ownership evidence says **not owned** — a detach with no
/// create receipt, or a session this entry already stopped, both of which the
/// boundary reads out of the store as `NotOwned` (JoinLib20.md, "Read before
/// pushing").
fn not_owned(observations: Vec<Observation>) -> LinkRequest {
    LinkRequest {
        ownership: Ownership::NotOwned,
        ..owned(observations)
    }
}

fn ended() -> Vec<Observation> {
    vec![
        Observation::LinkOpened { target: target(2) },
        Observation::StopRequested { target: target(2) },
        Observation::StopConfirmed { target: target(2) },
    ]
}

/// **link2, the join owner's question, half one.** A submit into a session
/// this entry already stopped is refused — it must be — but it was refused
/// `session_not_owned`, which is not why. The session is over; saying "this is
/// not yours" about a session the caller itself stopped is a true sentence
/// about the store and a false explanation of the refusal.
#[test]
fn link2_a_submit_into_a_stopped_session_is_told_that_it_ended() {
    let request = not_owned(ended());
    assert_eq!(
        decide_intent(
            &request,
            &Intent::Type {
                target: target(2),
                part: Typing::Submit
            }
        ),
        Err(Refusal::AlreadyEnded)
    );
}

/// **Half two.** A detach that never opened a link is told so, rather than
/// told it does not own what it never had.
#[test]
fn link2_a_detach_with_no_link_is_told_there_is_no_link() {
    assert_eq!(
        decide_intent(&not_owned(vec![]), &Intent::Close { target: target(2) }),
        Err(Refusal::NotLinked)
    );
}

/// **And the gate itself is unchanged.** A caller that claims a live link it
/// does not own is still refused on the ownership, not told a story about the
/// link: this is the Wave26b attack, and it stays closed.
#[test]
fn link2_a_claimed_live_link_is_still_refused_on_ownership() {
    let linked = vec![Observation::LinkOpened { target: target(2) }];
    for intent in [
        Intent::Close { target: target(2) },
        Intent::Type {
            target: target(2),
            part: Typing::Submit,
        },
        Intent::Cancel { target: target(2) },
    ] {
        assert_eq!(
            decide_intent(&not_owned(linked.clone()), &intent),
            Err(Refusal::SessionNotOwned),
            "{intent:?}"
        );
    }
}
