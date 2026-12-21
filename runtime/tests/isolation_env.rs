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

/// Wave23Review: a release must be the holder's own.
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
