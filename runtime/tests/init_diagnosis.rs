//! F06 — orchestrator init path diagnosis, as the spec states it.
//!
//! Nothing here touches a filesystem: every fact is a stated value, every label
//! is a dummy, and no remedy is a command.

use aigentry_runtime::init_diagnosis::{
    diagnose, AncestorFacts, Bit, Diagnosis, Kind, MissingFact, Owner, PathFacts, PrivateRootFacts,
    Problem, Remedy, Step,
};

fn ancestor(component: usize, label: &str) -> AncestorFacts {
    AncestorFacts {
        label: label.to_string(),
        component,
        kind: Kind::Directory,
        owner: Owner::Own,
        other_writable: Bit::No,
    }
}

fn private_root() -> PrivateRootFacts {
    PrivateRootFacts {
        label: "root/.private".to_string(),
        kind: Kind::Directory,
        owner: Owner::Own,
        other_writable: Bit::No,
        mode_0700: Bit::Yes,
        // The walk that observed this root saw a two-component path, which is
        // what `components()` states.
        root_components_observed: Some(2),
    }
}

/// The root's own path components: `home`, then `home/work`, the last being
/// the private root's parent.
fn components() -> Vec<String> {
    vec!["home".to_string(), "home/work".to_string()]
}

/// A fully observed, sound path.
fn sound() -> PathFacts {
    PathFacts {
        ancestors: vec![ancestor(0, "home"), ancestor(1, "home/work")],
        root_components: components(),
        private_root: private_root(),
        same_target_as_checked: Bit::Yes,
    }
}

fn step_1() -> Step {
    Step::Ancestor {
        index: 1,
        label: "home/work".to_string(),
    }
}

#[test]
fn f06_a_sound_path_is_ready() {
    assert_eq!(diagnose(&sound()), Diagnosis::Ready);
    assert!(diagnose(&sound()).is_ready());
}

/// A private root that is not there yet is what the init is *for*: it is not
/// reported as something the user must fix first.
#[test]
fn f06_a_missing_private_root_is_not_a_problem_to_fix_first() {
    let mut facts = sound();
    facts.private_root = PrivateRootFacts {
        label: "root/.private".to_string(),
        kind: Kind::Missing,
        // Not there, so neither can be observed — and that must not block.
        owner: Owner::NotObserved,
        other_writable: Bit::NotObserved,
        mode_0700: Bit::NotObserved,
        // The path it would be created at was still observed, and is the one
        // `components()` states.
        root_components_observed: Some(2),
    };
    assert_eq!(diagnose(&facts), Diagnosis::Ready);
}

/// Each rejection condition is its own answer: absent, link, other-writable and
/// foreign owner are told apart at the step where they occur (F06-B), and one
/// link does not stand in for the cause of everything else (F06-CH).
#[test]
fn f06_each_rejection_condition_is_distinguished() {
    let cases = [
        (
            AncestorFacts {
                kind: Kind::Missing,
                ..ancestor(1, "home/work")
            },
            Problem::Missing,
            Remedy::CreateThisAncestor,
        ),
        (
            AncestorFacts {
                kind: Kind::Symlink,
                ..ancestor(1, "home/work")
            },
            Problem::IsSymlink,
            Remedy::PrepareAnotherRoot,
        ),
        (
            AncestorFacts {
                kind: Kind::NotADirectory,
                ..ancestor(1, "home/work")
            },
            Problem::NotADirectory,
            Remedy::PrepareAnotherRoot,
        ),
        (
            AncestorFacts {
                owner: Owner::Foreign,
                ..ancestor(1, "home/work")
            },
            Problem::ForeignOwner,
            Remedy::PrepareAnotherRoot,
        ),
        (
            AncestorFacts {
                other_writable: Bit::Yes,
                ..ancestor(1, "home/work")
            },
            Problem::OtherWritable,
            Remedy::RestrictPermissionsElsewhere,
        ),
    ];
    for (facts, problem, remedy) in cases {
        let mut path = sound();
        path.ancestors[1] = facts;
        assert_eq!(
            diagnose(&path),
            Diagnosis::Blocked {
                step: step_1(),
                problem,
                remedy
            },
            "each condition names itself and its own condition to clear it"
        );
    }
}

/// The *first* failing step is the answer: an outer ancestor's problem is not
/// displaced by an inner one, and the step carries its position and its label.
#[test]
fn f06_the_first_failing_step_is_the_one_reported() {
    let mut facts = sound();
    facts.ancestors[0].kind = Kind::Missing;
    facts.ancestors[1].owner = Owner::Foreign;
    assert_eq!(
        diagnose(&facts),
        Diagnosis::Blocked {
            step: Step::Ancestor {
                index: 0,
                label: "home".to_string()
            },
            problem: Problem::Missing,
            remedy: Remedy::CreateThisAncestor
        }
    );
}

/// Nothing is ever reported healthy while a required fact was not observed, and
/// observed-missing is kept apart from not-observed.
#[test]
fn f06_an_unobserved_fact_is_never_ready_and_never_a_problem() {
    // Defaults are the unobserved values, so a fact nobody filled in holds.
    assert_eq!(Kind::default(), Kind::NotObserved);
    assert_eq!(Owner::default(), Owner::NotObserved);
    assert_eq!(Bit::default(), Bit::NotObserved);

    let unobserved = [
        (
            AncestorFacts {
                kind: Kind::NotObserved,
                ..ancestor(1, "home/work")
            },
            MissingFact::Kind,
        ),
        (
            AncestorFacts {
                owner: Owner::NotObserved,
                ..ancestor(1, "home/work")
            },
            MissingFact::Owner,
        ),
        (
            AncestorFacts {
                other_writable: Bit::NotObserved,
                ..ancestor(1, "home/work")
            },
            MissingFact::OtherWritable,
        ),
    ];
    for (facts, missing) in unobserved {
        let mut path = sound();
        path.ancestors[1] = facts;
        let got = diagnose(&path);
        assert_eq!(
            got,
            Diagnosis::Undetermined {
                step: step_1(),
                missing
            }
        );
        assert!(!got.is_ready(), "silence is not health");
    }

    // Observed-missing and not-observed are different answers at the same step.
    let mut absent = sound();
    absent.ancestors[1].kind = Kind::Missing;
    let mut unseen = sound();
    unseen.ancestors[1].kind = Kind::NotObserved;
    assert_ne!(diagnose(&absent), diagnose(&unseen));

    // The private root's own mode, and the same-target check, hold the same way.
    let mut no_mode = sound();
    no_mode.private_root.mode_0700 = Bit::NotObserved;
    assert_eq!(
        diagnose(&no_mode),
        Diagnosis::Undetermined {
            step: Step::PrivateRoot {
                label: "root/.private".to_string()
            },
            missing: MissingFact::Mode
        }
    );
    let mut unchecked = sound();
    unchecked.same_target_as_checked = Bit::NotObserved;
    assert_eq!(
        diagnose(&unchecked),
        Diagnosis::Undetermined {
            step: Step::SameTarget,
            missing: MissingFact::SameTarget
        }
    );
}

/// 0700 is not relaxed, and a path that changed since the check is stopped
/// before anything is written (F06-X).
#[test]
fn f06_the_private_root_mode_and_the_stale_check_each_stop_the_init() {
    let mut loose = sound();
    loose.private_root.mode_0700 = Bit::No;
    assert_eq!(
        diagnose(&loose),
        Diagnosis::Blocked {
            step: Step::PrivateRoot {
                label: "root/.private".to_string()
            },
            problem: Problem::ModeTooOpen,
            remedy: Remedy::RestrictPermissionsElsewhere
        }
    );

    let mut moved = sound();
    moved.same_target_as_checked = Bit::No;
    assert_eq!(
        diagnose(&moved),
        Diagnosis::Blocked {
            step: Step::SameTarget,
            problem: Problem::TargetChanged,
            remedy: Remedy::RecheckFromTheStart
        }
    );
}

/// An ancestor list that covers none of the stated components is not a pass
/// of the ones nobody looked at: the first uncovered component is the answer,
/// before the root or the check is reached. (Changed: the old expectation was
/// `Blocked { AncestorChain, ChainIncomplete, CheckTheWholeChain }`, which
/// could not say *which* part of the path was never looked at.)
#[test]
fn f06_no_stated_ancestors_is_not_a_pass_of_any() {
    let facts = PathFacts {
        ancestors: Vec::new(),
        root_components: components(),
        private_root: private_root(),
        same_target_as_checked: Bit::NotObserved,
    };
    assert_eq!(
        diagnose(&facts),
        Diagnosis::Blocked {
            step: Step::Component {
                index: 0,
                label: "home".to_string()
            },
            problem: Problem::ChainIncomplete,
            remedy: Remedy::CheckTheWholeChain
        }
    );
}

/// Completeness is derived from the components, and it is still step 0: a
/// definitely broken ancestor under an unstated path is answered about the
/// path. (Changed: `chain_complete: NotObserved` →
/// `Undetermined { AncestorChain, ChainComplete }` is now
/// `root_components: []` → `Undetermined { AncestorChain, RootComponents }`,
/// and the `chain_complete: No` half is gone with the flag — an incomplete
/// chain is found now, not declared.)
#[test]
fn f06_the_chain_is_checked_before_any_ancestor_is_judged() {
    let mut unstated = sound();
    unstated.root_components = Vec::new();
    assert_eq!(
        diagnose(&unstated),
        Diagnosis::Undetermined {
            step: Step::AncestorChain,
            missing: MissingFact::RootComponents
        }
    );

    let mut both = unstated.clone();
    both.ancestors[1].kind = Kind::Missing;
    assert_eq!(
        diagnose(&both),
        Diagnosis::Undetermined {
            step: Step::AncestorChain,
            missing: MissingFact::RootComponents
        }
    );
}

/// `PathFacts::default()` is the review's counterexample: nothing stated at
/// all, and `Ready` for the asking. Nothing default-shaped is ever ready, and
/// neither is a stated path nobody walked. (Changed: the loop over the three
/// `chain_complete` claims is gone with the flag; what it protected — an
/// empty walk is never ready — is kept and is now checked against the stated
/// components.)
#[test]
fn f06_an_empty_chain_is_never_ready_whatever_is_claimed_of_it() {
    assert!(!diagnose(&PathFacts::default()).is_ready());
    let facts = PathFacts {
        ancestors: Vec::new(),
        root_components: components(),
        private_root: private_root(),
        same_target_as_checked: Bit::Yes,
    };
    assert!(!diagnose(&facts).is_ready());
}

/// The private root's own writability by others is judged, not inferred from
/// its mode: 0700 and "nobody else may write" are two observations.
#[test]
fn f06_the_roots_own_other_writable_is_judged_on_its_own() {
    let mut open = sound();
    open.private_root.other_writable = Bit::Yes;
    assert_eq!(
        diagnose(&open),
        Diagnosis::Blocked {
            step: Step::PrivateRoot {
                label: "root/.private".to_string()
            },
            problem: Problem::OtherWritable,
            remedy: Remedy::RestrictPermissionsElsewhere
        }
    );

    let mut unobserved = sound();
    unobserved.private_root.other_writable = Bit::NotObserved;
    assert_eq!(
        diagnose(&unobserved),
        Diagnosis::Undetermined {
            step: Step::PrivateRoot {
                label: "root/.private".to_string()
            },
            missing: MissingFact::OtherWritable
        }
    );

    // It is asked before the mode, and 0700 does not answer it.
    let mut both = open.clone();
    both.private_root.mode_0700 = Bit::Yes;
    assert_eq!(
        diagnose(&both),
        Diagnosis::Blocked {
            step: Step::PrivateRoot {
                label: "root/.private".to_string()
            },
            problem: Problem::OtherWritable,
            remedy: Remedy::RestrictPermissionsElsewhere
        }
    );
}

// ── f6c · completeness is checked, not declared ──────────────────────────

/// Wave21's case: one sound directory that is not on this path, and a sound
/// root. f6b read it as `Ready` because completeness was the caller's claim.
/// It is now the first uncovered component, by name.
#[test]
fn f6c_a_sound_unrelated_directory_does_not_complete_the_chain() {
    let facts = PathFacts {
        ancestors: vec![ancestor(0, "home")],
        root_components: components(),
        private_root: private_root(),
        same_target_as_checked: Bit::Yes,
    };
    assert_eq!(
        diagnose(&facts),
        Diagnosis::Blocked {
            step: Step::Component {
                index: 1,
                label: "home/work".to_string()
            },
            problem: Problem::ChainIncomplete,
            remedy: Remedy::CheckTheWholeChain
        },
        "the root's own parent was never looked at"
    );
}

/// Each way the chain can fail to cover the path exactly once, each with its
/// own name. No two share a Problem, and none of them is `Ready`.
#[test]
fn f6c_every_chain_fault_is_named_separately() {
    let case = |ancestors: Vec<AncestorFacts>| PathFacts {
        ancestors,
        root_components: components(),
        private_root: private_root(),
        same_target_as_checked: Bit::Yes,
    };

    // A duplicate: `home` twice, `home/work` never.
    assert_eq!(
        diagnose(&case(vec![ancestor(0, "home"), ancestor(0, "home-again")])),
        Diagnosis::Blocked {
            step: Step::Component {
                index: 0,
                label: "home".to_string()
            },
            problem: Problem::ChainDuplicated,
            remedy: Remedy::CheckTheWholeChain
        }
    );

    // An entry naming no listed component.
    assert_eq!(
        diagnose(&case(vec![
            ancestor(0, "home"),
            ancestor(1, "home/work"),
            ancestor(2, "somewhere/else"),
        ])),
        Diagnosis::Blocked {
            step: Step::Ancestor {
                index: 2,
                label: "somewhere/else".to_string()
            },
            problem: Problem::ChainEntryUnknown,
            remedy: Remedy::CheckTheWholeChain
        }
    );

    // Every component exactly once, in the wrong order.
    assert_eq!(
        diagnose(&case(vec![ancestor(1, "home/work"), ancestor(0, "home")])),
        Diagnosis::Blocked {
            step: Step::Ancestor {
                index: 0,
                label: "home/work".to_string()
            },
            problem: Problem::ChainOutOfOrder,
            remedy: Remedy::CheckTheWholeChain
        }
    );

    // A count mismatch is not a fifth cause: too few entries is a gap, too
    // many is a duplicate or an unknown entry, and each is reported as that.
    let too_few = diagnose(&case(vec![ancestor(0, "home")]));
    assert!(matches!(
        too_few,
        Diagnosis::Blocked {
            problem: Problem::ChainIncomplete,
            ..
        }
    ));
    let too_many = diagnose(&case(vec![
        ancestor(0, "home"),
        ancestor(1, "home/work"),
        ancestor(1, "home/work"),
    ]));
    assert!(matches!(
        too_many,
        Diagnosis::Blocked {
            problem: Problem::ChainDuplicated,
            ..
        }
    ));
}

/// The components are opaque: the kernel matches positions, never strings. A
/// chain whose labels say nothing about the components still passes when the
/// positions line up, and a chain whose labels match perfectly still fails
/// when a position is missing.
#[test]
fn f6c_components_are_positions_and_never_parsed_strings() {
    let odd_labels = PathFacts {
        ancestors: vec![ancestor(0, "x"), ancestor(1, "y")],
        root_components: components(),
        private_root: private_root(),
        same_target_as_checked: Bit::Yes,
    };
    assert_eq!(diagnose(&odd_labels), Diagnosis::Ready);

    let matching_labels_missing_slot = PathFacts {
        ancestors: vec![ancestor(0, "home"), ancestor(0, "home/work")],
        root_components: components(),
        private_root: private_root(),
        same_target_as_checked: Bit::Yes,
    };
    assert!(!diagnose(&matching_labels_missing_slot).is_ready());
}
