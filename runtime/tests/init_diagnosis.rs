//! F06 — orchestrator init path diagnosis, as the spec states it.
//!
//! Nothing here touches a filesystem: every fact is a stated value, every label
//! is a dummy, and no remedy is a command.

use aigentry_runtime::init_diagnosis::{
    diagnose, AncestorFacts, Bit, Diagnosis, Kind, MissingFact, Owner, PathFacts, PrivateRootFacts,
    Problem, Remedy, Step,
};

fn ancestor(label: &str) -> AncestorFacts {
    AncestorFacts {
        label: label.to_string(),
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
        mode_0700: Bit::Yes,
    }
}

/// A fully observed, sound path.
fn sound() -> PathFacts {
    PathFacts {
        ancestors: vec![ancestor("home"), ancestor("home/work")],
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
        mode_0700: Bit::NotObserved,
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
                ..ancestor("home/work")
            },
            Problem::Missing,
            Remedy::CreateThisAncestor,
        ),
        (
            AncestorFacts {
                kind: Kind::Symlink,
                ..ancestor("home/work")
            },
            Problem::IsSymlink,
            Remedy::PrepareAnotherRoot,
        ),
        (
            AncestorFacts {
                kind: Kind::NotADirectory,
                ..ancestor("home/work")
            },
            Problem::NotADirectory,
            Remedy::PrepareAnotherRoot,
        ),
        (
            AncestorFacts {
                owner: Owner::Foreign,
                ..ancestor("home/work")
            },
            Problem::ForeignOwner,
            Remedy::PrepareAnotherRoot,
        ),
        (
            AncestorFacts {
                other_writable: Bit::Yes,
                ..ancestor("home/work")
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
                ..ancestor("home/work")
            },
            MissingFact::Kind,
        ),
        (
            AncestorFacts {
                owner: Owner::NotObserved,
                ..ancestor("home/work")
            },
            MissingFact::Owner,
        ),
        (
            AncestorFacts {
                other_writable: Bit::NotObserved,
                ..ancestor("home/work")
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

/// An empty ancestor list diagnoses the root and the check only — it is not an
/// implicit pass of ancestors nobody stated.
#[test]
fn f06_no_stated_ancestors_is_not_a_pass_of_any() {
    let facts = PathFacts {
        ancestors: Vec::new(),
        private_root: private_root(),
        same_target_as_checked: Bit::NotObserved,
    };
    assert_eq!(
        diagnose(&facts),
        Diagnosis::Undetermined {
            step: Step::SameTarget,
            missing: MissingFact::SameTarget
        }
    );
}
