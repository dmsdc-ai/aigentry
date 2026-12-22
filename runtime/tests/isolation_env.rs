//! H07 — the isolated acceptance environment, as the spec states it.
//!
//! These cases judge *typed evidence only*. Nothing here creates a directory,
//! binds a port, spawns a child, reads an environment variable or signals any
//! process: the permission-to-run decision is separated from evidence
//! collection, and only the decision lives in this crate. What a real harness
//! must still prove is listed in `out/H7.md`.
//!
//! Every identifier below is a dummy label. No path and no secret appears
//! here, and none can appear in a diagnostic: the reason vocabulary is closed.

use std::collections::{BTreeMap, BTreeSet};

use aigentry_runtime::isolation::{
    admit, decide, decide_with, is_label, recovery_plan, Attempt, Children, Decision, Exposure,
    ExposureState, LabelField, Ledger, Observed, Platform, PortPlan, Reason, Resource, Separation,
    ServiceObservation, Surface,
};

/// Judge one attempt against an empty ledger, explicitly.
///
/// The cases below are about everything *except* cross-attempt sharing, and
/// `decide` now holds on `SharingUndecided` for an attempt that claims
/// something. Saying "an empty ledger" out loud keeps each case about its own
/// subject; the sharing rule has its own cases.
fn judge(attempt: &Attempt) -> Decision {
    decide_with(attempt, &Ledger::new())
}

/// Every guarded resource proven at the given strength.
fn all(separation: Separation) -> BTreeMap<Resource, Separation> {
    [
        Resource::Home,
        Resource::Prefix,
        Resource::Cache,
        Resource::Binary,
    ]
    .into_iter()
    .map(|r| (r, separation))
    .collect()
}

/// A synthetic pre-existing service, observed unchanged across the attempt.
fn steady_service() -> ServiceObservation {
    ServiceObservation {
        service: "svc-pre".to_string(),
        pid_before: Some(4242),
        pid_after: Some(4242),
        state_before: "running".to_string(),
        state_after: "running".to_string(),
    }
}

/// A fully separated attempt on its own unique ports: the adopted shape.
fn clean_attempt() -> Attempt {
    Attempt {
        test_id: "h07-a".to_string(),
        platform: Platform {
            os: "disposable-os".to_string(),
            cpu: "arm64".to_string(),
        },
        surface: Surface::Cli,
        separation: all(Separation::DisposableOs),
        ports: PortPlan {
            requested: vec![40_101, 40_102],
            occupied: vec![],
            permitted: (40_000, 40_999),
            separation: Separation::DisposableOs,
        },
        exposure: Exposure::checked_clear(),
        services: Observed::Seen(vec![steady_service()]),
        claims: BTreeSet::from(["store-a".to_string()]),
        children: Children {
            owned: vec!["child-a1".to_string()],
            foreign: Observed::none_seen(),
        },
    }
}

// ── the spec's own first Red ───────────────────────────────────────────────

/// Environment-variable redirection is not isolation, and never becomes it.
#[test]
fn env_variable_redirection_alone_is_never_adopted() {
    let attempt = Attempt {
        separation: all(Separation::EnvironmentRedirect),
        ..clean_attempt()
    };
    let decision = judge(&attempt);
    assert!(!decision.is_adopt(), "{decision:?}");
    assert_eq!(
        decision,
        Decision::Refused {
            reasons: vec![
                Reason::EnvironmentRedirectionOnly(Resource::Home),
                Reason::EnvironmentRedirectionOnly(Resource::Prefix),
                Reason::EnvironmentRedirectionOnly(Resource::Cache),
                Reason::EnvironmentRedirectionOnly(Resource::Binary),
            ]
        }
    );
}

/// One redirected resource among three proven ones is still not isolation.
#[test]
fn a_single_redirected_resource_sinks_the_attempt() {
    let mut separation = all(Separation::DisposableOs);
    separation.insert(Resource::Cache, Separation::EnvironmentRedirect);
    let decision = judge(&Attempt {
        separation,
        ..clean_attempt()
    });
    assert_eq!(
        decision,
        Decision::Refused {
            reasons: vec![Reason::EnvironmentRedirectionOnly(Resource::Cache)]
        }
    );
}

/// Silence is not evidence: an unstated resource holds rather than passes.
#[test]
fn an_unstated_resource_is_held_not_assumed() {
    let mut separation = all(Separation::DisposableOs);
    separation.remove(&Resource::Prefix);
    let decision = judge(&Attempt {
        separation,
        ..clean_attempt()
    });
    assert_eq!(
        decision,
        Decision::Hold {
            reasons: vec![Reason::SeparationUnproven(Resource::Prefix)],
            reselect_ports: None,
        }
    );
}

/// H07-CH: a GUI surface may not rest on a redirection, by name.
#[test]
fn h07_ch_gui_isolation_by_environment_variable_is_rejected() {
    let decision = judge(&Attempt {
        surface: Surface::Gui,
        separation: all(Separation::EnvironmentRedirect),
        ..clean_attempt()
    });
    assert!(decision
        .reasons()
        .contains(&Reason::GuiRequiresOsSeparation));
    assert!(!decision.is_adopt());
}

// ── H07-N · the separated profile ──────────────────────────────────────────

/// A VM profile on unique ports, with the synthetic pre-existing service the
/// same before and after, is adopted.
#[test]
fn h07_n_separate_profile_unique_ports_untouched_service_is_adopted() {
    let attempt = clean_attempt();
    assert_eq!(judge(&attempt), Decision::Adopt);
    let service = &attempt.services.items()[0];
    assert_eq!(service.pid_before, service.pid_after, "same PID");
    assert_eq!(service.state_before, service.state_after, "same state");
}

/// A pre-existing service that did not come back as it was is refused, even
/// when everything else is in order.
#[test]
fn h07_n_a_disturbed_pre_existing_service_is_refused() {
    let decision = judge(&Attempt {
        services: Observed::Seen(vec![ServiceObservation {
            pid_after: Some(9999),
            ..steady_service()
        }]),
        ..clean_attempt()
    });
    assert_eq!(
        decision,
        Decision::Refused {
            reasons: vec![Reason::PreExistingServiceDisturbed]
        }
    );
}

/// A release must be the holder's own.
///
/// h7e made `assign` crate-visible so nothing could record a claim it was not
/// granted. `Ledger::release` was still public over any `test_id`, so a refused
/// attempt cleared the holder's claims and was then adopted legitimately. A
/// release now needs the [`Holding`] the adoption returned, and a test id is no
/// longer an argument anywhere — there is nothing here for a caller to forge.
#[test]
fn h07_a_release_is_only_the_holders_own() {
    let first = clean_attempt();
    let mut ledger = Ledger::new();
    let first_grant = admit(&first, &mut ledger)
        .into_holding()
        .expect("the first attempt holds it");
    assert_eq!(ledger.holder("store-a"), Some("h07-a"));

    let second = Attempt {
        test_id: "h07-b".to_string(),
        ..clean_attempt()
    };
    let refused = admit(&second, &mut ledger);
    assert_eq!(
        refused.decision(),
        &Decision::Refused {
            reasons: vec![Reason::ResourceAlreadyAssigned]
        }
    );
    // A refusal is handed no grant at all, so there is nothing it may release:
    // the hole is closed by there being no key, not by a check on the id.
    assert_eq!(refused.into_holding(), None);
    assert_eq!(
        ledger.holder("store-a"),
        Some("h07-a"),
        "another attempt's claims are not a caller's to clear"
    );

    // The holder's own grant does release them, and only once: a spent grant is
    // not a second key, and the claims are the next attempt's to take through
    // the entry point.
    assert!(ledger.release(&first_grant));
    assert_eq!(ledger.holder("store-a"), None);
    assert!(
        !ledger.release(&first_grant),
        "a spent grant releases nothing"
    );
    assert!(admit(&second, &mut ledger).is_adopt());
}

/// A grant is to one adoption, not to a name: re-admitting the same attempt
/// supersedes the old grant, so a grant kept from an earlier run of the same
/// test id cannot release what the current run holds.
#[test]
fn h07_a_superseded_grant_releases_nothing() {
    let attempt = clean_attempt();
    let mut ledger = Ledger::new();
    let old = admit(&attempt, &mut ledger)
        .into_holding()
        .expect("adopted once");
    let current = admit(&attempt, &mut ledger)
        .into_holding()
        .expect("re-admitting the holder is not a collision with itself");
    assert_ne!(old, current);

    assert!(!ledger.release(&old), "the old grant is not current");
    assert_eq!(
        ledger.holder("store-a"),
        Some("h07-a"),
        "and the current run still holds its claims"
    );
    assert!(ledger.release(&current));
    assert_eq!(ledger.holder("store-a"), None);
}

/// Two attempts may never share one service or store.
#[test]
fn h07_n_two_attempts_never_share_one_service_or_store() {
    let first = clean_attempt();
    let mut ledger = Ledger::new();
    // `admit` is the module's own entry point and the only writer: deciding
    // and recording are one step, so nothing can record a claim it was not
    // granted. `Ledger::assign` is crate-visible and this call does not
    // compile from outside — see `logs22/2310-probe-pol9e-assign.log`.
    let held = admit(&first, &mut ledger)
        .into_holding()
        .expect("the first attempt holds it, and holds the grant for it");
    assert_eq!(ledger.holder("store-a"), Some("h07-a"));

    let second = Attempt {
        test_id: "h07-b".to_string(),
        ..clean_attempt()
    };
    assert_eq!(
        decide_with(&second, &ledger),
        Decision::Refused {
            reasons: vec![Reason::ResourceAlreadyAssigned]
        }
    );
    // Through the entry point the refusal records nothing at all, instead of
    // relying on the caller to notice the claims it could not take.
    // Changed expectation (h7e: `admit(..)` was the `Decision`). h7f answers
    // with `Admitted`, which carries the grant an adoption was given; the
    // judgement itself is unchanged.
    assert_eq!(
        admit(&second, &mut ledger).decision(),
        &Decision::Refused {
            reasons: vec![Reason::ResourceAlreadyAssigned]
        }
    );
    assert_eq!(
        ledger.holder("store-a"),
        Some("h07-a"),
        "and it still holds"
    );

    // Once the first attempt is done, the store is free again — released with
    // the grant its own adoption was given (h7f).
    assert!(ledger.release(&held));
    assert_eq!(decide_with(&second, &ledger), Decision::Adopt);
}

/// An `Adopt` is the recording step's own answer, not a judgement that hopes
/// the recording agreed with it.
///
/// h7d guarded this with a `debug_assert!` on `assign`'s return and discarded
/// the value. A `debug_assert!` is not compiled under `--release`, which is
/// the profile this ships in, so a disagreement there would have returned
/// `Adopt` with the claims held by nobody — an attempt owning a store the
/// ledger says is free, which is the half-ownership the single-writer rule
/// exists to prevent. This case states the invariant the return value now
/// carries, and the suite is run under both profiles.
#[test]
fn h07_n_an_adoption_is_recorded_by_the_very_step_that_answers_it() {
    let first = clean_attempt();
    let mut ledger = Ledger::new();

    assert_eq!(admit(&first, &mut ledger).decision(), &Decision::Adopt);
    for claim in &first.claims {
        assert_eq!(
            ledger.holder(claim),
            Some(first.test_id.as_str()),
            "an adoption that recorded nothing is not an adoption"
        );
    }

    // A second attempt collides, and the answer comes back as a refusal with
    // the ledger untouched — whatever the profile, because nothing about this
    // path is an assertion.
    let second = Attempt {
        test_id: "h07-b".to_string(),
        ..clean_attempt()
    };
    assert_eq!(
        admit(&second, &mut ledger).decision(),
        &Decision::Refused {
            reasons: vec![Reason::ResourceAlreadyAssigned]
        }
    );
    for claim in &second.claims {
        assert_eq!(ledger.holder(claim), Some(first.test_id.as_str()));
    }

    // And re-admitting the holder itself is not a collision with itself.
    assert_eq!(admit(&first, &mut ledger).decision(), &Decision::Adopt);
    assert_eq!(ledger.holder("store-a"), Some("h07-a"));
}

// ── H07-B · an occupied port ───────────────────────────────────────────────

/// The clash is reported with a permitted reselection, and the occupant is
/// never stopped: moving is the attempt's job, not the service's.
#[test]
fn h07_b_an_occupied_port_yields_a_reselection_and_stops_nothing() {
    let attempt = Attempt {
        ports: PortPlan {
            requested: vec![40_101, 40_102],
            occupied: vec![40_102, 41_500],
            permitted: (40_000, 40_999),
            separation: Separation::OsSandbox,
        },
        ..clean_attempt()
    };
    // The port space itself is not separated in this case: the host occupant
    // really is reachable.
    let attempt = Attempt {
        ports: PortPlan {
            separation: Separation::Unproven,
            ..attempt.ports
        },
        ..attempt
    };
    let Decision::Hold {
        reasons,
        reselect_ports,
    } = judge(&attempt)
    else {
        panic!("a port clash holds, it does not refuse or adopt");
    };
    assert_eq!(reasons, vec![Reason::PortOccupied(40_102)]);
    let plan = reselect_ports.expect("a reselection is offered");
    assert_eq!(plan.permitted, (40_000, 40_999));
    assert_eq!(plan.excluding, vec![40_102], "41500 is outside the range");
    assert!(
        !plan.stop_existing_service,
        "the existing service is never stopped"
    );
    // And the recovery plan still leaves that service running.
    assert_eq!(
        recovery_plan(&attempt).leave_services_running,
        vec!["svc-pre".to_string()]
    );
}

/// A port outside the permitted range is held too, with its own reason.
#[test]
fn h07_b_a_port_outside_the_permitted_range_is_held() {
    let decision = judge(&Attempt {
        ports: PortPlan {
            requested: vec![22],
            occupied: vec![],
            permitted: (40_000, 40_999),
            separation: Separation::Unproven,
        },
        ..clean_attempt()
    });
    assert_eq!(
        decision.reasons(),
        [Reason::PortOutsidePermittedRange(22)].as_slice()
    );
}

/// Inside a VM's own port space, a host-side occupant is not a clash.
#[test]
fn h07_b_an_os_level_port_space_is_not_in_conflict_with_the_host() {
    let decision = judge(&Attempt {
        ports: PortPlan {
            requested: vec![40_102],
            occupied: vec![40_102],
            permitted: (40_000, 40_999),
            separation: Separation::DisposableOs,
        },
        ..clean_attempt()
    });
    assert_eq!(decision, Decision::Adopt);
}

// ── H07-X · possible exposure of real mounts or credentials ────────────────

/// A possible exposure holds the combination. The decision is reached from
/// evidence alone, before anything is started — there is nothing in this
/// module that *could* start an application.
#[test]
fn h07_x_possible_real_mount_or_credential_exposure_is_held_before_any_start() {
    for exposure in [
        Exposure {
            real_mounts: ExposureState::Present,
            ..Exposure::checked_clear()
        },
        Exposure {
            credentials: ExposureState::Present,
            ..Exposure::checked_clear()
        },
        Exposure {
            auto_login: ExposureState::Present,
            ..Exposure::checked_clear()
        },
        Exposure {
            publish_path: ExposureState::Present,
            ..Exposure::checked_clear()
        },
    ] {
        let decision = judge(&Attempt {
            exposure,
            ..clean_attempt()
        });
        assert!(!decision.is_adopt(), "{exposure:?} must not be adopted");
        assert!(
            matches!(decision, Decision::Hold { .. }),
            "{exposure:?} is held, not refused: the harness can remove it"
        );
    }
}

/// The one-answer accessor agrees with the four separate flags.
#[test]
fn h07_x_any_exposure_agrees_with_the_named_ones() {
    assert!(!Exposure::checked_clear().any_present());
    assert!(Exposure::checked_clear().fully_examined());
    assert!(!Exposure::default().fully_examined());
    assert!(Exposure {
        credentials: ExposureState::Present,
        ..Exposure::checked_clear()
    }
    .any_present());
}

/// A possibility is enough: all four at once, all four named.
#[test]
fn h07_x_every_exposure_is_named_separately() {
    let decision = judge(&Attempt {
        exposure: Exposure {
            real_mounts: ExposureState::Present,
            credentials: ExposureState::Present,
            auto_login: ExposureState::Present,
            publish_path: ExposureState::Present,
        },
        ..clean_attempt()
    });
    assert_eq!(
        decision,
        Decision::Hold {
            reasons: vec![
                Reason::RealMountExposure,
                Reason::CredentialExposure,
                Reason::AutoLoginExposure,
                Reason::PublishPathExposure,
            ],
            reselect_ports: None,
        }
    );
}

// ── H07-R · cancellation ───────────────────────────────────────────────────

/// Cancel reclaims owned children only, never signals another session, and
/// keeps the environment and the logs as two distinct preserved things.
#[test]
fn h07_r_cancel_reclaims_only_owned_children_and_signals_no_one_else() {
    let attempt = Attempt {
        children: Children {
            owned: vec!["child-a1".to_string(), "child-a2".to_string()],
            foreign: Observed::Seen(vec!["other-session-1".to_string()]),
        },
        ..clean_attempt()
    };
    let plan = recovery_plan(&attempt);
    assert_eq!(
        plan.reclaim,
        vec!["child-a1".to_string(), "child-a2".to_string()]
    );
    assert_eq!(plan.never_signal, vec!["other-session-1".to_string()]);
    assert!(
        !plan.reclaim.contains(&"other-session-1".to_string()),
        "another session is never reclaimed"
    );
    assert_eq!(plan.leave_services_running, vec!["svc-pre".to_string()]);
    assert!(plan.preserve_environment);
    assert!(plan.preserve_logs_separately);
}

/// A child claimed as both owned and foreign is not reclaimed: a contradictory
/// ownership claim is not a licence to signal.
#[test]
fn h07_r_a_contradictory_ownership_claim_never_licenses_a_signal() {
    let plan = recovery_plan(&Attempt {
        children: Children {
            owned: vec!["disputed".to_string(), "child-a1".to_string()],
            foreign: Observed::Seen(vec!["disputed".to_string()]),
        },
        ..clean_attempt()
    });
    assert_eq!(plan.reclaim, vec!["child-a1".to_string()]);
    assert_eq!(plan.never_signal, vec!["disputed".to_string()]);
}

/// A foreign process inside the environment refuses the attempt outright: the
/// environment was not dedicated after all.
#[test]
fn h07_r_a_foreign_process_inside_the_environment_is_refused() {
    let decision = judge(&Attempt {
        children: Children {
            owned: vec![],
            foreign: Observed::Seen(vec!["other-session-1".to_string()]),
        },
        ..clean_attempt()
    });
    assert_eq!(
        decision,
        Decision::Refused {
            reasons: vec![Reason::ForeignChildPresent]
        }
    );
}

/// The target must be stated; an unnamed OS or CPU is not a target.
#[test]
fn an_unstated_platform_is_refused() {
    let decision = judge(&Attempt {
        platform: Platform {
            os: "  ".to_string(),
            cpu: "arm64".to_string(),
        },
        ..clean_attempt()
    });
    assert!(decision.reasons().contains(&Reason::PlatformUnstated));
}

/// No diagnostic can carry a path or a secret: the vocabulary is closed and
/// every reason renders to a fixed shape.
#[test]
fn no_diagnostic_can_carry_a_path_or_a_secret() {
    let attempt = Attempt {
        separation: all(Separation::EnvironmentRedirect),
        exposure: Exposure {
            credentials: ExposureState::Present,
            ..Exposure::checked_clear()
        },
        ..clean_attempt()
    };
    let rendered = format!("{:?}", judge(&attempt));
    assert!(!rendered.contains('/'), "{rendered}");
    assert!(!rendered.contains('\\'), "{rendered}");
    assert!(!rendered.contains("secret"), "{rendered}");
}

// ── silence is not evidence, in every category ─────────────────────────────

/// An unexamined exposure is not a clear one. The default must hold, not adopt:
/// "never looked" and "looked and found nothing" may not be the same value.
#[test]
fn an_unexamined_exposure_is_not_a_clear_one() {
    let decision = judge(&Attempt {
        exposure: Exposure::default(),
        ..clean_attempt()
    });
    assert!(
        !decision.is_adopt(),
        "unknown exposure must hold: {decision:?}"
    );
    assert_eq!(
        decision,
        Decision::Hold {
            reasons: vec![
                Reason::RealMountExposureUnknown,
                Reason::CredentialExposureUnknown,
                Reason::AutoLoginExposureUnknown,
                Reason::PublishPathExposureUnknown,
            ],
            reselect_ports: None,
        }
    );
}

/// One unexamined category among three cleared ones still holds.
#[test]
fn a_single_unexamined_exposure_category_still_holds() {
    let decision = judge(&Attempt {
        exposure: Exposure {
            credentials: ExposureState::Unknown,
            ..Exposure::checked_clear()
        },
        ..clean_attempt()
    });
    assert_eq!(
        decision,
        Decision::Hold {
            reasons: vec![Reason::CredentialExposureUnknown],
            reselect_ports: None,
        }
    );
}

/// Nobody looked at what was already running: that is not "nothing was".
#[test]
fn unobserved_pre_existing_services_hold() {
    let decision = judge(&Attempt {
        services: Observed::NotObserved,
        ..clean_attempt()
    });
    assert_eq!(
        decision,
        Decision::Hold {
            reasons: vec![Reason::PreExistingServicesNotObserved],
            reselect_ports: None,
        }
    );
}

/// Nobody enumerated the processes inside the environment: also a hold.
#[test]
fn unobserved_foreign_children_hold() {
    let decision = judge(&Attempt {
        children: Children {
            owned: vec!["child-a1".to_string()],
            foreign: Observed::NotObserved,
        },
        ..clean_attempt()
    });
    assert_eq!(
        decision,
        Decision::Hold {
            reasons: vec![Reason::ForeignChildrenNotObserved],
            reselect_ports: None,
        }
    );
}

/// Two blanks are not a matching identity: a service observation with no pid
/// and no state on either side is incomplete evidence, not proof it was
/// untouched.
#[test]
fn a_blank_service_observation_is_not_unchanged_evidence() {
    let decision = judge(&Attempt {
        services: Observed::Seen(vec![ServiceObservation {
            service: "svc-pre".to_string(),
            pid_before: None,
            pid_after: None,
            state_before: String::new(),
            state_after: String::new(),
        }]),
        ..clean_attempt()
    });
    assert_eq!(
        decision,
        Decision::Hold {
            reasons: vec![Reason::PreExistingServiceEvidenceIncomplete],
            reselect_ports: None,
        }
    );
}

/// A pid on one side only is incomplete too.
#[test]
fn a_half_stated_service_observation_is_incomplete() {
    let decision = judge(&Attempt {
        services: Observed::Seen(vec![ServiceObservation {
            pid_after: None,
            ..steady_service()
        }]),
        ..clean_attempt()
    });
    assert!(decision
        .reasons()
        .contains(&Reason::PreExistingServiceEvidenceIncomplete));
    assert!(!decision.is_adopt());
}

// ── the stated port separation is judged, not ignored ──────────────────────

/// A `Resource::Ports` entry stating an environment redirection is refused,
/// not silently dropped.
#[test]
fn a_stated_environment_redirect_for_ports_is_never_ignored() {
    let mut separation = all(Separation::DisposableOs);
    separation.insert(Resource::Ports, Separation::EnvironmentRedirect);
    let decision = judge(&Attempt {
        separation,
        ..clean_attempt()
    });
    assert_eq!(
        decision,
        Decision::Refused {
            reasons: vec![Reason::EnvironmentRedirectionOnly(Resource::Ports)]
        }
    );
}

/// A weak stated port separation beats a strong claim in the plan: the
/// occupant on this host is reachable after all, so the clash is real.
#[test]
fn the_weaker_of_the_two_port_statements_decides() {
    let mut separation = all(Separation::DisposableOs);
    separation.insert(Resource::Ports, Separation::Unproven);
    let decision = judge(&Attempt {
        separation,
        ports: PortPlan {
            requested: vec![40_102],
            occupied: vec![40_102],
            permitted: (40_000, 40_999),
            // The plan claims a VM's own port space; the map says nothing was
            // proven. The weaker statement wins.
            separation: Separation::DisposableOs,
        },
        ..clean_attempt()
    });
    assert!(decision.reasons().contains(&Reason::PortOccupied(40_102)));
}

// ── the convenience entry cannot skip the sharing rule ─────────────────────

/// `decide` has no ledger, so it cannot decide sharing: an attempt that claims
/// a service or store is held rather than adopted.
#[test]
fn the_ledgerless_entry_never_adopts_an_attempt_that_claims_something() {
    let attempt = clean_attempt();
    assert!(!attempt.claims.is_empty(), "this attempt claims a store");
    assert_eq!(
        decide(&attempt),
        Decision::Hold {
            reasons: vec![Reason::SharingUndecided],
            reselect_ports: None,
        }
    );
    // With a ledger consulted, the same evidence is adopted.
    assert_eq!(decide_with(&attempt, &Ledger::new()), Decision::Adopt);
}

/// An attempt that claims nothing has nothing to share, so it is unaffected.
#[test]
fn the_ledgerless_entry_still_adopts_an_attempt_that_claims_nothing() {
    let attempt = Attempt {
        claims: BTreeSet::new(),
        ..clean_attempt()
    };
    assert_eq!(decide(&attempt), Decision::Adopt);
}

// ── harness-chosen labels are the one place a path could ride in ───────────

/// A test id is a harness-chosen string. A path in it puts a path in the
/// answer, so it must be a label and nothing else.
#[test]
fn a_test_id_that_is_not_a_label_is_refused_without_echoing_it() {
    let decision = judge(&Attempt {
        test_id: "/private/var/secrets/token".to_string(),
        ..clean_attempt()
    });
    let rendered = format!("{decision:?}");
    assert!(!rendered.contains('/'), "never echoed: {rendered}");
    assert!(
        matches!(decision, Decision::Refused { .. }),
        "a bad label refuses, it never holds: {decision:?}"
    );
    assert_eq!(
        decision,
        Decision::Refused {
            reasons: vec![Reason::LabelNotPermitted(LabelField::TestId)]
        }
    );
}

/// The alphabet is closed and bounded on both ends.
#[test]
fn the_label_alphabet_is_closed() {
    for good in ["a", "h07-a", "svc_pre", "child-a1", &"x".repeat(64)] {
        assert!(is_label(good), "{good}");
    }
    for bad in [
        "",
        &"x".repeat(65),
        "has space",
        "../etc/passwd",
        "/abs/path",
        "dot.separated",
        "유니코드",
        "nul\0byte",
    ] {
        assert!(!is_label(bad), "{bad:?}");
    }
}

/// Every harness-chosen field is checked, and each names only its field.
#[test]
fn every_harness_chosen_label_field_is_checked_without_echoing() {
    let bad = "/private/var/secret".to_string();
    let cases: [(Attempt, LabelField); 5] = [
        (
            Attempt {
                test_id: bad.clone(),
                ..clean_attempt()
            },
            LabelField::TestId,
        ),
        (
            Attempt {
                services: Observed::Seen(vec![ServiceObservation {
                    service: bad.clone(),
                    ..steady_service()
                }]),
                ..clean_attempt()
            },
            LabelField::ServiceName,
        ),
        (
            Attempt {
                children: Children {
                    owned: vec![bad.clone()],
                    foreign: Observed::none_seen(),
                },
                ..clean_attempt()
            },
            LabelField::OwnedChild,
        ),
        (
            Attempt {
                children: Children {
                    owned: vec![],
                    foreign: Observed::Seen(vec![bad.clone()]),
                },
                ..clean_attempt()
            },
            LabelField::ForeignChild,
        ),
        (
            Attempt {
                claims: BTreeSet::from([bad.clone()]),
                ..clean_attempt()
            },
            LabelField::Claim,
        ),
    ];
    for (attempt, field) in cases {
        let decision = judge(&attempt);
        assert!(
            decision
                .reasons()
                .contains(&Reason::LabelNotPermitted(field)),
            "{field:?}: {decision:?}"
        );
        assert!(
            matches!(decision, Decision::Refused { .. }),
            "{field:?} must refuse, never hold: {decision:?}"
        );
        let rendered = format!("{decision:?}");
        assert!(!rendered.contains('/'), "{field:?}: {rendered}");
        assert!(!rendered.contains("secret"), "{field:?}: {rendered}");
    }
}

/// A malformed label is a refusal even where the rest of the evidence is only
/// partial — it can never be completed into an adoption.
#[test]
fn a_malformed_label_refuses_even_alongside_holds() {
    let decision = judge(&Attempt {
        test_id: "has space".to_string(),
        exposure: Exposure::default(),
        services: Observed::NotObserved,
        ..clean_attempt()
    });
    assert!(matches!(decision, Decision::Refused { .. }), "{decision:?}");
    assert_eq!(
        decision.reasons(),
        [Reason::LabelNotPermitted(LabelField::TestId)].as_slice(),
        "the refusal is what is reported"
    );
}

/// A recovery plan hands back no label that is not a label, in either list.
#[test]
fn a_recovery_plan_hands_back_no_unlabelled_child() {
    let plan = recovery_plan(&Attempt {
        children: Children {
            owned: vec!["child-a1".to_string(), "/tmp/child.sock".to_string()],
            foreign: Observed::Seen(vec!["/tmp/other.sock".to_string()]),
        },
        ..clean_attempt()
    });
    assert_eq!(plan.reclaim, vec!["child-a1".to_string()]);
    assert!(plan.never_signal.is_empty(), "{:?}", plan.never_signal);
    let rendered = format!("{plan:?}");
    assert!(!rendered.contains("/tmp"), "{rendered}");
}

// --- The ledger as a tenant of a durable claim table. ------------------

use aigentry_runtime::isolation::{
    admit_in, expire, ClaimTable, Contents, Expiry, Holding, Liveness, MemoryClaimTable, TableFault,
};

/// An attempt that claims one service and is otherwise sound.
fn claimant(test_id: &str, claim: &str) -> Attempt {
    let mut attempt = clean_attempt();
    attempt.test_id = test_id.to_string();
    attempt.claims = BTreeSet::from([claim.to_string()]);
    attempt
}

/// R1 — the claims are read from the table, not from a process's memory.
#[test]
fn h07_claims_are_read_from_the_table() {
    let mut table = MemoryClaimTable::new();
    let first = admit_in(&claimant("t-one", "svc-a"), &mut table);
    assert!(first.is_adopt(), "{:?}", first.decision());
    assert_eq!(table.claims().expect("readable")["svc-a"], "t-one");

    // A second process reading the same table does not adopt what t-one holds.
    let second = admit_in(&claimant("t-two", "svc-a"), &mut table);
    assert!(!second.is_adopt(), "{:?}", second.decision());
    assert!(second.into_holding().is_none());
}

/// R6 — an unreadable table refuses admit, and never reads as "nothing held".
#[test]
fn h07_an_unreadable_table_refuses_and_never_starts_from_empty() {
    let mut table = MemoryClaimTable::unreadable();
    assert!(matches!(table.claims(), Err(TableFault::Damaged)));
    let answer = admit_in(&claimant("t-one", "svc-a"), &mut table);
    assert!(!answer.is_adopt(), "{:?}", answer.decision());
    match answer.decision() {
        Decision::Refused { reasons } => {
            assert!(
                reasons.contains(&Reason::ClaimTableFault(TableFault::Damaged)),
                "{reasons:?}"
            );
        }
        other => panic!("an unreadable table must refuse, not {other:?}"),
    }
}

/// R2 — deciding and recording are one window: a refusal records nothing, and
/// an adoption's claims are in the table before the answer is returned.
#[test]
fn h07_admit_and_record_are_one_window() {
    let mut table = MemoryClaimTable::new();
    let refused = admit_in(&claimant("not a label", "svc-a"), &mut table);
    assert!(!refused.is_adopt(), "{:?}", refused.decision());
    assert!(
        table.claims().expect("readable").is_empty(),
        "a refusal recorded a claim"
    );

    let adopted = admit_in(&claimant("t-one", "svc-a"), &mut table);
    assert!(adopted.is_adopt(), "{:?}", adopted.decision());
    assert_eq!(table.claims().expect("readable").len(), 1);
}

/// R3 — the grant counter is the table's, and it never restarts. A grant
/// recovered from before cannot release the new holder's claims.
#[test]
fn h07_a_recovered_grant_cannot_release_the_new_holders_claims() {
    // The table as the store read it back: one claim held, and grants already
    // issued up to 7.
    let mut table = MemoryClaimTable::recovered(7, [("svc-a", "t-old")]);
    // The old holder's key, as a process from before would still hold it.
    let stale = admit_in(&claimant("t-old", "svc-a"), &mut table)
        .into_holding()
        .expect("the same attempt may be re-admitted");

    // Liveness declares t-old dead, so its claims go, and t-new takes them.
    assert_eq!(
        expire(&mut table, "t-old", Liveness::DeadDeclaredByLivenessOwner),
        Ok(Expiry::Expired)
    );
    let fresh = admit_in(&claimant("t-new", "svc-a"), &mut table)
        .into_holding()
        .expect("adopted after expiry");

    // The grant never restarted: it is past the recovered watermark.
    assert!(table.next_grant() > 7, "{}", table.next_grant());
    // And the stale key opens nothing.
    assert_eq!(table.release(&stale), Ok(false));
    assert_eq!(table.claims().expect("readable")["svc-a"], "t-new");
    // The real holder's key still works.
    assert_eq!(table.release(&fresh), Ok(true));
    assert!(table.claims().expect("readable").is_empty());
}

/// R4/R5 — release is the holder's alone, and expiry belongs to liveness.
#[test]
fn h07_expiry_is_livenesss_word_and_release_is_the_holders() {
    let mut table = MemoryClaimTable::new();
    let holding = admit_in(&claimant("t-one", "svc-a"), &mut table)
        .into_holding()
        .expect("adopted");
    // Nobody may expire a holder nobody declared dead.
    assert_eq!(
        expire(&mut table, "t-one", Liveness::NotObserved),
        Ok(Expiry::RefusedLivenessNotStated)
    );
    assert_eq!(
        expire(&mut table, "t-one", Liveness::Alive),
        Ok(Expiry::RefusedHolderIsAlive)
    );
    assert_eq!(table.claims().expect("readable")["svc-a"], "t-one");
    // The holder's own key still releases.
    assert_eq!(table.release(&holding), Ok(true));
    // An unreadable table refuses a release too, rather than reporting one.
    let mut broken = MemoryClaimTable::unreadable();
    assert_eq!(broken.release(&holding), Err(TableFault::Damaged));
    assert_eq!(
        expire(&mut broken, "t-one", Liveness::DeadDeclaredByLivenessOwner),
        Err(TableFault::Damaged)
    );
}

// --- The ledger's faults, and who may expire a holder. -----------------

use aigentry_runtime::isolation::{
    expire_holding, AdmitFault, Claims, Expired, ExpiryBasis, ExpiryWarrant, SweepReason,
};

/// Five faults, five answers. "Never created" and "damaged" are
/// opposite errands for an operator; a wedged lease and an unwritten record
/// are different again, and a platform that cannot hold a table at all is not
/// a broken file. None of them reads as an empty table, and none as a grant.
#[test]
fn every_table_fault_is_its_own_answer() {
    let faults = [
        TableFault::NeverCreated,
        TableFault::NotWritten,
        TableFault::LeaseLost,
        TableFault::UnsupportedOnPlatform,
        TableFault::Damaged,
    ];
    let mut seen = std::collections::BTreeSet::new();
    for fault in faults {
        let mut table = MemoryClaimTable::faulting(fault);
        assert_eq!(table.claims(), Err(fault), "a fault read as a table");

        let answer = admit_in(&claimant("t-one", "svc-a"), &mut table);
        assert!(!answer.is_adopt(), "a fault granted a claim");
        assert!(answer.into_holding().is_none());

        match MemoryClaimTable::faulting(fault).claims() {
            Err(got) => assert!(seen.insert(format!("{got:?}")), "two faults, one answer"),
            Ok(_) => panic!("a fault read as an empty table"),
        }
    }
    assert_eq!(seen.len(), 5);
}

/// The operator's half: the refusal carries the fault, so the answer
/// says which errand this is.
#[test]
fn the_refusal_carries_the_fault_it_was() {
    let mut table = MemoryClaimTable::faulting(TableFault::NeverCreated);
    match admit_in(&claimant("t-one", "svc-a"), &mut table).decision() {
        Decision::Refused { reasons } => assert!(
            reasons.contains(&Reason::ClaimTableFault(TableFault::NeverCreated)),
            "{reasons:?}"
        ),
        other => panic!("a fault must refuse, not {other:?}"),
    }
}

/// Expiring a holder takes a warrant, never a bare id: the holder's
/// own receipt, or the liveness owner's declaration with a reason the table
/// records. `ExpiryWarrant` has no public constructor, so no caller can write
/// one from a name it chose.
#[test]
fn an_expiry_states_who_authorised_it_and_why() {
    let mut table = MemoryClaimTable::new();
    let holding = admit_in(&claimant("t-one", "svc-a"), &mut table)
        .into_holding()
        .expect("adopted");

    // The liveness owner's sweep. The warrant is minted by `expire`, where the
    // liveness word is checked, and the reason is recorded.
    assert_eq!(
        expire(&mut table, "t-one", Liveness::NotObserved),
        Ok(Expiry::RefusedLivenessNotStated)
    );
    assert!(table.expiries().is_empty(), "a refusal recorded an expiry");

    assert_eq!(
        expire(&mut table, "t-one", Liveness::DeadDeclaredByLivenessOwner),
        Ok(Expiry::Expired)
    );
    assert_eq!(
        table.expiries(),
        vec![(
            "t-one".to_string(),
            "declared_dead_by_liveness_owner".to_string()
        )]
    );

    // The holder's own receipt is the other authority, and it is recorded as
    // what it was.
    let mut own = MemoryClaimTable::new();
    let mine = admit_in(&claimant("t-two", "svc-b"), &mut own)
        .into_holding()
        .expect("adopted");
    assert_eq!(expire_holding(&mut own, &mine), Ok(Expiry::Expired));
    assert_eq!(
        own.expiries(),
        vec![("t-two".to_string(), "holder_receipt".to_string())]
    );
    assert!(own.claims().expect("readable").is_empty());

    // And the warrant says both halves out loud.
    let warrant: &ExpiryWarrant = &table.warrants()[0];
    assert_eq!(warrant.holder(), "t-one");
    assert!(matches!(
        warrant.basis(),
        ExpiryBasis::LivenessSweep {
            reason: SweepReason::DeclaredDeadByLivenessOwner
        }
    ));
    drop(holding);
}

/// **The widening.** A holding receipt is minted in exactly one place — the
/// kernel, after a table says its write returned. An implementor outside the
/// crate cannot mint one (it has no constructor to call and no field to fill);
/// it returns *the grant its own storage published*, and the kernel turns that
/// into the receipt. This case is that implementor: it compiles, it is
/// admitted through, and nowhere in it is a `Holding` built.
#[test]
fn an_outside_implementor_publishes_a_grant_and_never_mints_a_receipt() {
    struct Outside {
        held: aigentry_runtime::isolation::Claims,
        issued: u64,
    }

    impl ClaimTable for Outside {
        fn claims(&self) -> Result<aigentry_runtime::isolation::Claims, TableFault> {
            Ok(self.held.clone())
        }
        fn admit_and_record(
            &mut self,
            attempt: &aigentry_runtime::isolation::Attempt,
        ) -> Result<u64, aigentry_runtime::isolation::AdmitFault> {
            for claim in &attempt.claims {
                self.held.insert(claim.clone(), attempt.test_id.clone());
            }
            self.issued += 1;
            // The published grant, not a receipt: there is no `Holding` to
            // return from here, and that is the point.
            Ok(self.issued)
        }
        fn grant_of(&self, _holder: &str) -> Result<Option<u64>, TableFault> {
            Err(TableFault::NotWritten)
        }
        fn release(&mut self, _holding: &Holding) -> Result<bool, TableFault> {
            Err(TableFault::NotWritten)
        }
        fn expire_holder(&mut self, _warrant: &ExpiryWarrant) -> Result<Expired, TableFault> {
            Err(TableFault::NotWritten)
        }
    }

    let mut table = Outside {
        held: aigentry_runtime::isolation::Claims::new(),
        issued: 7,
    };
    let holding = admit_in(&claimant("t-one", "svc-a"), &mut table)
        .into_holding()
        .expect("adopted");
    assert_eq!(holding.test_id(), "t-one");
    assert_eq!(table.issued, 8, "the table's own counter published it");
}

/// A warrant is authority over **one adoption**, not over a name. It carries
/// the grant it was minted against, so a copy kept from an earlier adoption
/// drops nothing once that name has been admitted again — the claims it would
/// drop belong to somebody else by then.
#[test]
fn h07_a_warrant_from_an_earlier_adoption_expires_nothing() {
    let mut table = MemoryClaimTable::new();
    let first = admit_in(&claimant("t-one", "svc-a"), &mut table);
    assert!(first.is_adopt(), "{:?}", first.decision());
    assert_eq!(
        expire(&mut table, "t-one", Liveness::DeadDeclaredByLivenessOwner),
        Ok(Expiry::Expired)
    );
    let kept = table.warrants().pop().expect("the sweep left its warrant");

    // The same name is admitted again: a new adoption, a new grant.
    let second = admit_in(&claimant("t-one", "svc-a"), &mut table);
    assert!(second.is_adopt(), "{:?}", second.decision());

    assert_eq!(
        table.expire_holder(&kept),
        Ok(Expired::GrantSuperseded),
        "a warrant from the previous adoption was honoured"
    );
    assert_eq!(
        table.claims().expect("readable").get("svc-a"),
        Some(&"t-one".to_string()),
        "the new adoption's claim was dropped by an old warrant"
    );
}

/// The reason is **recorded**, and the caller can see that it was. A table
/// that drops it satisfies the trait's shape and is still caught: the expiry
/// is refused rather than reported, because an expiry nobody can account for
/// afterwards is indistinguishable from a theft.
#[test]
fn h07_a_table_that_does_not_record_the_reason_does_not_expire() {
    struct Forgetful(Claims);

    impl ClaimTable for Forgetful {
        fn claims(&self) -> Result<Claims, TableFault> {
            Ok(self.0.clone())
        }
        fn grant_of(&self, holder: &str) -> Result<Option<u64>, TableFault> {
            Ok(self.0.values().any(|who| who == holder).then_some(1))
        }
        fn admit_and_record(&mut self, attempt: &Attempt) -> Result<u64, AdmitFault> {
            for claim in &attempt.claims {
                self.0.insert(claim.clone(), attempt.test_id.clone());
            }
            Ok(1)
        }
        fn release(&mut self, _holding: &Holding) -> Result<bool, TableFault> {
            Ok(false)
        }
        fn expire_holder(&mut self, warrant: &ExpiryWarrant) -> Result<Expired, TableFault> {
            self.0.retain(|_, who| who != warrant.holder());
            // Says it recorded something it did not.
            Ok(Expired::Recorded {
                reason: String::new(),
            })
        }
    }

    let mut table = Forgetful(Claims::from([("svc-a".to_string(), "t-one".to_string())]));
    assert_eq!(
        expire(&mut table, "t-one", Liveness::DeadDeclaredByLivenessOwner),
        Ok(Expiry::RefusedReasonNotRecorded)
    );
}

/// When the judgement and the recording disagree, the refusal wins — and it
/// says **which** claims the table found taken. The table knew their names;
/// an operator reading the answer should not have to guess which service is
/// the contested one. Names the table holds, nothing the caller stated, and
/// still no holder: that would tell one harness about another's run.
#[test]
fn h07_a_claim_the_table_reports_taken_is_named_in_the_refusal() {
    /// Reads as free and then reports the claim taken: the window between
    /// deciding and recording, which is the only way this arm is reached.
    struct Racing;

    impl ClaimTable for Racing {
        fn claims(&self) -> Result<Claims, TableFault> {
            Ok(Claims::new())
        }
        fn grant_of(&self, _holder: &str) -> Result<Option<u64>, TableFault> {
            Ok(None)
        }
        fn admit_and_record(&mut self, _attempt: &Attempt) -> Result<u64, AdmitFault> {
            Err(AdmitFault::Taken(vec!["svc-a".to_string()]))
        }
        fn release(&mut self, _holding: &Holding) -> Result<bool, TableFault> {
            Ok(false)
        }
        fn expire_holder(&mut self, _warrant: &ExpiryWarrant) -> Result<Expired, TableFault> {
            Ok(Expired::NoSuchHolder)
        }
    }

    let answer = admit_in(&claimant("t-two", "svc-a"), &mut Racing);
    match answer.decision() {
        Decision::Refused { reasons } => assert!(
            reasons.contains(&Reason::ClaimsTakenByAnother(vec!["svc-a".to_string()])),
            "the taken claim is not named: {reasons:?}"
        ),
        other => panic!("a taken claim must refuse, not {other:?}"),
    }
    assert!(answer.into_holding().is_none(), "a refusal minted a grant");
}

/// Three more errands the first five could not name. A table that is there
/// and refuses to be read is not a damaged one; a storage layer that fails
/// mid-read is neither; and a path that is a link where a table should be is
/// a question about the path, not about the table's contents. Each refuses,
/// each is its own word, and none reads as an empty table or as a grant.
#[test]
fn a_fault_that_is_not_about_the_contents_says_so() {
    for (fault, name) in [
        (TableFault::PermissionDenied, "permission_denied"),
        (TableFault::StorageFailed, "storage_failed"),
        (TableFault::PathNotTrusted, "path_not_trusted"),
    ] {
        let mut table = MemoryClaimTable::faulting(fault);
        assert_eq!(table.claims(), Err(fault), "a fault read as a table");
        assert_eq!(fault.name(), name);

        let answer = admit_in(&claimant("t-one", "svc-a"), &mut table);
        assert!(!answer.is_adopt(), "a fault granted a claim");
        match answer.decision() {
            Decision::Refused { reasons } => {
                assert!(
                    reasons.contains(&Reason::ClaimTableFault(fault)),
                    "{reasons:?}"
                );
            }
            other => panic!("a fault must refuse, not {other:?}"),
        }
        assert!(answer.into_holding().is_none());
    }
}

/// A test id that is not a label is a malformed **request**, and a table
/// saying so is not a table fault: accusing the storage of a caller's
/// mistake sends an operator to the wrong place entirely. The answer is the
/// refusal the request earns.
#[test]
fn a_table_reporting_a_malformed_request_does_not_accuse_the_table() {
    struct Picky;

    impl ClaimTable for Picky {
        fn claims(&self) -> Result<Claims, TableFault> {
            Ok(Claims::new())
        }
        fn grant_of(&self, _holder: &str) -> Result<Option<u64>, TableFault> {
            Ok(None)
        }
        fn admit_and_record(&mut self, _attempt: &Attempt) -> Result<u64, AdmitFault> {
            Err(AdmitFault::IdNotALabel)
        }
        fn release(&mut self, _holding: &Holding) -> Result<bool, TableFault> {
            Ok(false)
        }
        fn expire_holder(&mut self, _warrant: &ExpiryWarrant) -> Result<Expired, TableFault> {
            Ok(Expired::NoSuchHolder)
        }
    }

    let answer = admit_in(&claimant("t-one", "svc-a"), &mut Picky);
    match answer.decision() {
        Decision::Refused { reasons } => {
            assert_eq!(
                reasons,
                &vec![Reason::LabelNotPermitted(LabelField::TestId)]
            );
            assert!(
                !reasons
                    .iter()
                    .any(|r| matches!(r, Reason::ClaimTableFault(_))),
                "a malformed request was blamed on the table: {reasons:?}"
            );
        }
        other => panic!("a malformed id must refuse, not {other:?}"),
    }
    assert!(answer.into_holding().is_none());
}

/// What a fault says about the table's *contents* is the question a caller
/// acts on, and one word used to answer it for every fault. A table that
/// could not be read is not a table known to be wrong: offering repair for a
/// permission denial sends somebody to recover a file that is intact.
#[test]
fn a_table_that_could_not_be_read_is_not_offered_repair() {
    for fault in [
        TableFault::PermissionDenied,
        TableFault::StorageFailed,
        TableFault::PathNotTrusted,
        TableFault::LeaseLost,
        TableFault::NotWritten,
    ] {
        assert_eq!(
            fault.contents(),
            Contents::NotRead,
            "{} was read as a statement about the contents",
            fault.name()
        );
        assert!(
            !fault.offers_repair(),
            "{} offered a recovery errand on a table nobody read",
            fault.name()
        );
    }

    // Only bytes that were read and are not a table are a recovery errand.
    assert_eq!(TableFault::Damaged.contents(), Contents::KnownWrong);
    assert!(TableFault::Damaged.offers_repair());

    // Absent and impossible are their own answers: neither is repair.
    assert_eq!(TableFault::NeverCreated.contents(), Contents::Absent);
    assert_eq!(
        TableFault::UnsupportedOnPlatform.contents(),
        Contents::NotPossible
    );
    assert!(!TableFault::NeverCreated.offers_repair());
    assert!(!TableFault::UnsupportedOnPlatform.offers_repair());
}

/// Every fault answers, and the four answers are distinct: a caller that
/// matches on the grouping never falls through to a default.
#[test]
fn each_contents_answer_is_reached_and_they_are_four() {
    let all = [
        TableFault::NeverCreated,
        TableFault::NotWritten,
        TableFault::LeaseLost,
        TableFault::UnsupportedOnPlatform,
        TableFault::Damaged,
        TableFault::PermissionDenied,
        TableFault::StorageFailed,
        TableFault::PathNotTrusted,
    ];
    let mut seen: Vec<Contents> = Vec::new();
    for fault in all {
        let c = fault.contents();
        if !seen.contains(&c) {
            seen.push(c);
        }
    }
    assert_eq!(seen.len(), 4, "a grouping nothing reaches is not a fact");
    assert_eq!(all.len(), 8, "every fault must answer");
}
