//! Path identity — an independent case set against the ownership kernel.
//!
//! Separators come from a stated [`PathPlatform`], the case fold is the
//! kernel's default, and a conflict that exists only because of the fold is
//! named [`Overlap::OnlyUnderFold`] rather than hidden inside a boolean.
//! These cases are written against the public API and kept deliberately
//! separate from the kernel's own suite.
//!
//! Every case runs to completion on macOS and Linux, because the platform is
//! a **parameter** rather than a `cfg!` read: this file needs no
//! `cfg!(windows)` anywhere, and none of its cases is platform-only.
//!
//! Two arms the kernel's own suite does not reach are covered here:
//! `PathPlatform::Unix` (that suite uses `windows` and unstated only) and a
//! path spelled with both separators at once.

use aigentry_runtime::ownership::{AliasFault, Normalizer, Overlap, PathKey, PathPlatform};

fn at(platform: PathPlatform) -> Normalizer {
    Normalizer::new().with_platform(platform)
}

/// A claim the kernel accepts. Panics with the fault if it does not, so a case that
/// meant to compare two keys never silently compares something else.
fn key(norm: &Normalizer, raw: &str) -> PathKey {
    norm.normalize(raw)
        .unwrap_or_else(|fault| panic!("{raw:?} was refused as a claim: {fault:?}"))
}

/// `a` and `b` under one normalizer, as the scheduler would compare them.
fn overlap(norm: &Normalizer, a: &str, b: &str) -> Overlap {
    norm.overlap(&key(norm, a), &key(norm, b))
}

// ---------------------------------------------------------------- // cases of the path-identity contract, re-expressed against the kernel.

/// Case 1 — `a\..\b` is seen as traversal when `\` is a separator. The
/// kernel answers more strongly than the contract asked: it is not a claim at
/// all, because two spellings of one file would compare as different keys.
#[test]
fn c1_a_backslash_traversal_is_seen_as_traversal_on_windows() {
    for platform in [PathPlatform::Windows, PathPlatform::NotObserved] {
        assert_eq!(
            at(platform).normalize("a\\..\\b"),
            Err(AliasFault::NotNormalised),
            "{platform:?}: traversal through a backslash was not seen"
        );
    }
    // And the forward-slash spelling is refused the same way, on every
    // platform: the rule is about `..`, not about which key was pressed.
    for platform in [
        PathPlatform::Windows,
        PathPlatform::NotObserved,
        PathPlatform::Unix,
    ] {
        assert_eq!(
            at(platform).normalize("a/../b"),
            Err(AliasFault::NotNormalised),
            "{platform:?}"
        );
    }
}

/// Case 2 — `a\f` and `a/f` are one file on Windows, so two writers overlap.
/// This is the pair the whole unit exists for.
#[test]
fn c2_two_spellings_of_one_file_overlap_on_windows() {
    assert_eq!(
        overlap(&at(PathPlatform::Windows), "a\\f", "a/f"),
        Overlap::Same,
        "the two spellings are one file, not a fold-only coincidence"
    );
}

/// Case 3 — the guard against over-fixing: on an **observed** unix filesystem
/// `\` is an ordinary character in a filename, so `a\f` stays one segment.
#[test]
fn c3_a_backslash_is_an_ordinary_character_in_an_observed_unix_filename() {
    let unix = at(PathPlatform::Unix);
    assert_eq!(key(&unix, "a\\f").0, vec!["a\\f"]);
    assert_eq!(key(&unix, "a/f").0, vec!["a", "f"]);
    assert_eq!(
        overlap(&unix, "a\\f", "a/f"),
        Overlap::No,
        "two different unix files were treated as one"
    );
}

/// Case 4 — `A/f` and `a/f`. the kernel answers `OnlyUnderFold`: one resource, and
/// the answer says that only the fold made it one. That is an overlap — the
/// row is deferred — and it is *not* `Same`, which is the distinction the kernel
/// exists to keep.
#[test]
fn c4_two_case_spellings_overlap_under_the_fold_and_say_so() {
    for platform in [PathPlatform::Windows, PathPlatform::NotObserved] {
        let answer = overlap(&at(platform), "A/f", "a/f");
        assert_eq!(answer, Overlap::OnlyUnderFold, "{platform:?}");
        assert_ne!(
            answer,
            Overlap::No,
            "{platform:?}: a real contention was missed"
        );
        assert_ne!(
            answer,
            Overlap::Same,
            "{platform:?}: a fold was reported as an unconditional overlap"
        );
    }
}

/// Case 5 — **corrected**. The spec wrote this as "on unix `A/f` and `a/f` do
/// not overlap", and the kernel answers `OnlyUnderFold` for it
/// (measured: `left: OnlyUnderFold, right: No`).
///
/// That is a **wrong case, not a kernel defect**, and the counterexample is
/// the machine these cases run on: macOS is a unix and its default filesystem
/// folds case, so `A/f` and `a/f` really are one file here. Case sensitivity
/// is a property of the *filesystem*, not of the OS — ext4 folds nothing, APFS
/// folds by default, both are "unix" — while a `PathPlatform` says only which
/// separators a path is spelled with. The original case conflated the two and
/// would have let two writers onto one file on a default Mac.
///
/// So the fold is lifted by an **observed** case-sensitive root, which is what
/// this case now asserts, and `Unix` alone does not lift it.
#[test]
fn c5_the_fold_is_lifted_by_an_observed_root_not_by_the_platform() {
    // The platform alone does not lift it — over-refusal, named as such.
    assert_eq!(
        overlap(&at(PathPlatform::Unix), "A/f", "a/f"),
        Overlap::OnlyUnderFold,
        "a stated platform must not be read as a statement about case"
    );

    // An observed case-sensitive root does, and then the second writer is
    // legitimate on every platform that spells the path the same way.
    for platform in [PathPlatform::Unix, PathPlatform::Windows] {
        let observed = at(platform).with_case_sensitive_root("A");
        assert_eq!(
            observed.overlap(&key(&observed, "A/f"), &key(&observed, "a/f")),
            Overlap::No,
            "{platform:?}: an observed case-sensitive root did not lift the fold"
        );
    }
}

/// Case 6 — **corrected**, in the direction case 5 was corrected in. It used
/// to assert that `Ä/f` and `ä/f` are [`Overlap::No`] on every platform,
/// because the fold is ASCII-only. Stating that limit is not the same as
/// failing closed on it: on the default macOS filesystem — the one these cases
/// run on — the two really are one file, so the old answer let two writers onto
/// one path.
///
/// The rule is about the *answer*, not about which table the fold uses: a pair
/// that differs only by a case fold overlaps under the fold unless the root was
/// **observed** case-sensitive. An ASCII-only comparison cannot see a non-ASCII
/// pair, so what the comparison does not know must not be reported as "two
/// different resources".
#[test]
fn c6_a_non_ascii_case_pair_overlaps_under_the_fold_unless_the_root_is_observed() {
    for platform in [
        PathPlatform::Windows,
        PathPlatform::Unix,
        PathPlatform::NotObserved,
    ] {
        let answer = overlap(&at(platform), "Ä/f", "ä/f");
        assert_eq!(
            answer,
            Overlap::OnlyUnderFold,
            "{platform:?}: a non-ASCII case pair was called two resources; on a \
             case-folding filesystem that is two writers onto one file"
        );
        assert_ne!(
            answer,
            Overlap::Same,
            "{platform:?}: a fold reported as certain"
        );
    }

    // And an observed case-sensitive root lifts it, exactly as for ASCII.
    let observed = at(PathPlatform::Unix).with_case_sensitive_root("Ä");
    assert_eq!(
        observed.overlap(&key(&observed, "Ä/f"), &key(&observed, "ä/f")),
        Overlap::No,
        "an observed case-sensitive root did not lift the fold for a non-ASCII pair"
    );
}

fn source(file: &str) -> String {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src")
        .join(file);
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("cannot read {}: {e}", path.display()))
}

/// Case 7 — one crate, one separator **answer**. `roots.rs:300` still decides
/// with `cfg!(windows)`, so it cannot be asked for a target it was not
/// compiled for; the kernel's `PathPlatform` can. What is pinned is therefore that
/// the two agree for the same input on the target this build is for — not that
/// the two state the rule the same way, because they no longer do.
#[test]
fn c7_the_crate_gives_one_separator_answer_for_this_target() {
    let roots = source("roots.rs");
    assert!(
        roots.contains("c == '/' || (cfg!(windows) && c == '\\\\')"),
        "roots.rs no longer states the separator rule this case compares against"
    );

    // The platform this build is for, named as the kernel names it.
    let host = if cfg!(windows) {
        PathPlatform::Windows
    } else {
        PathPlatform::Unix
    };
    let splits = key(&at(host), "a\\f").0.len() > 1;
    assert_eq!(
        splits,
        cfg!(windows),
        "the kernel and `roots.rs` disagree about `\\` on this target"
    );
}

/// Case 8 — `context.rs`'s `to_lowercase` is not this unit's business: a
/// locale-independent Unicode fold, identical on every platform. Pinned so a
/// later "portability fix" trips a case instead of landing quietly.
#[test]
fn c8_the_unicode_fold_in_context_is_left_exactly_as_it_was() {
    let context = source("context.rs");
    assert!(
        context.contains(".to_lowercase()"),
        "context.rs's Unicode fold was changed or removed; these cases do not touch it"
    );
    assert!(
        !context.contains("to_ascii_lowercase"),
        "context.rs was narrowed to an ASCII fold; that is not this unit's change"
    );
}

// ------------------------------------------- the four the kernel's own suite does not
// have. Measured: the kernel's boundary suite exercises `windows` and unstated
// only — the word `unix` appears in none of its tests, so the `Unix` arm of
// `PathPlatform::is_separator` is reached by nothing it ships — and no case of
// its own spells one path with both separators.

/// (a) Two spellings of one file, at the kernel rather than the op. The kernel's
/// `c04_op_separators_are_normalised_from_the_stated_platform` asserts this
/// through a scheduling answer (`counts == (1, 1)`); this asserts the identity
/// itself, so a change in the scheduler cannot make it pass for the wrong
/// reason.
#[test]
fn n1_two_spellings_of_one_file_are_one_key_segment_for_segment() {
    for platform in [PathPlatform::Windows, PathPlatform::NotObserved] {
        let norm = at(platform);
        assert_eq!(
            key(&norm, "dir\\f").0,
            key(&norm, "dir/f").0,
            "{platform:?}: the two spellings produced different segments"
        );
        assert_eq!(
            overlap(&norm, "dir\\f", "dir/f"),
            Overlap::Same,
            "{platform:?}"
        );
        // Unconditionally one file: not a fold-only coincidence.
        assert_ne!(overlap(&norm, "dir\\f", "dir/f"), Overlap::OnlyUnderFold);
    }
}

/// (b) `\` as a legal file-name character on an observed unix filesystem. The
/// `Unix` arm is reached by no test the kernel ships; without it, widening the
/// separator set to every platform would pass the kernel's own suite unnoticed.
#[test]
fn n2_a_backslash_is_a_filename_character_on_an_observed_unix() {
    let unix = at(PathPlatform::Unix);

    // One segment, kept exactly as written.
    assert_eq!(key(&unix, "dir\\f").0, vec!["dir\\f"]);
    assert_eq!(key(&unix, "a\\b\\c").0, vec!["a\\b\\c"]);

    // So it is a *different* file from the nested one, and from a file whose
    // name merely starts the same way.
    assert_eq!(overlap(&unix, "dir\\f", "dir/f"), Overlap::No);
    assert_eq!(overlap(&unix, "dir\\f", "dir\\g"), Overlap::No);

    // And a `..` inside such a name is not traversal on unix: it is a name.
    assert_eq!(key(&unix, "a\\..\\b").0, vec!["a\\..\\b"]);
}

/// (c) A path spelled with **both** separators at once — the shape a config
/// file written on one platform and read on another actually has.
#[test]
fn n3_a_mixed_separator_path_splits_on_both_where_both_are_separators() {
    for platform in [PathPlatform::Windows, PathPlatform::NotObserved] {
        let norm = at(platform);
        assert_eq!(key(&norm, "a/b\\c").0, vec!["a", "b", "c"], "{platform:?}");
        // Every spelling of the same three segments is the same file.
        for spelling in ["a\\b\\c", "a/b/c", "a\\b/c"] {
            assert_eq!(
                overlap(&norm, "a/b\\c", spelling),
                Overlap::Same,
                "{platform:?}: {spelling:?}"
            );
        }
    }

    // On an observed unix the same string is two segments, the second of which
    // happens to contain a backslash — and it is not the nested file.
    let unix = at(PathPlatform::Unix);
    assert_eq!(key(&unix, "a/b\\c").0, vec!["a", "b\\c"]);
    assert_eq!(overlap(&unix, "a/b\\c", "a/b/c"), Overlap::No);
}

/// (d) The fold-only conflict, told apart from a real one in the same case.
/// the kernel keeps the distinction in the type; this pins that the two answers are
/// actually different for the two situations, which is the only thing that
/// makes the name worth having.
#[test]
fn n4_a_fold_only_conflict_is_distinguishable_from_a_real_one() {
    let norm = at(PathPlatform::NotObserved);

    // Real: the same file however it is spelled.
    assert_eq!(overlap(&norm, "dir/f", "dir\\f"), Overlap::Same);
    // Fold-only: one file *if* this filesystem folds case.
    assert_eq!(overlap(&norm, "dir/f", "dir/F"), Overlap::OnlyUnderFold);
    // Neither: two files on any filesystem.
    assert_eq!(overlap(&norm, "dir/f", "dir/g"), Overlap::No);

    // The three are three distinct answers, which is the point of the enum.
    let answers = [
        overlap(&norm, "dir/f", "dir\\f"),
        overlap(&norm, "dir/f", "dir/F"),
        overlap(&norm, "dir/f", "dir/g"),
    ];
    for (i, a) in answers.iter().enumerate() {
        for b in &answers[i + 1..] {
            assert_ne!(
                a, b,
                "a fold-only conflict is not told apart from a real one: {answers:?}"
            );
        }
    }

    // A directory ancestor is the same resource, and that is not a fold.
    assert_eq!(overlap(&norm, "dir", "dir/f"), Overlap::Same);
}

// ------------------------------------------- the two neighbours of the fold.
// Each must answer what the fold decides, or be refused by name. A silent
// `No` is the one answer none of them may give: it claims two resources on
// evidence the comparison does not have.

/// Neighbour 1 — the **same letter written two ways**. `Ä` is one scalar
/// (U+00C4); `A` followed by U+0308 is two, and a filesystem that stores one
/// form and is asked for the other hands back the same file. The fold here is
/// a case fold, not a normalisation: it does not decide this question.
///
/// So the claim is refused by name rather than answered. `AliasFault::
/// NotNormalised` is the existing word for exactly this situation — "two
/// spellings of one file compare as different keys, so such a path cannot be
/// a claim at all" — and a refused claim is what a caller can act on.
#[test]
fn a_decomposed_spelling_is_refused_by_name_not_answered_as_a_second_file() {
    let composed = "\u{00C4}/f"; // Ä/f
    let decomposed = "A\u{0308}/f"; // A + combining diaeresis, then /f
    assert_ne!(
        composed, decomposed,
        "the two spellings must differ as text"
    );

    for platform in [
        PathPlatform::Windows,
        PathPlatform::Unix,
        PathPlatform::NotObserved,
    ] {
        let norm = at(platform);
        assert_eq!(
            norm.normalize(decomposed),
            Err(AliasFault::NotNormalised),
            "{platform:?}: a decomposed spelling was accepted as a claim, so it \
             would compare as a second file"
        );
        // The composed spelling stays an ordinary claim.
        assert!(norm.normalize(composed).is_ok(), "{platform:?}");
    }
}

/// Neighbour 2 — a letter whose two cases are **different lengths**. `İ`
/// (U+0130) lowercases to `i` plus a combining dot above: two scalars from
/// one. An ASCII fold cannot see it; a Unicode fold can, and what it decides
/// is that `İ` and `i` are **not** the same letter folded — the dot survives.
///
/// So the answer is `No`, and it is a decided `No`, not an unseen one: the
/// case states it so a later widening of the fold has to argue with it.
#[test]
fn a_case_pair_of_unequal_length_is_decided_by_the_fold_not_missed_by_it() {
    assert_eq!("\u{0130}".to_lowercase(), "i\u{0307}");
    for platform in [
        PathPlatform::Windows,
        PathPlatform::Unix,
        PathPlatform::NotObserved,
    ] {
        let norm = at(platform);
        assert_eq!(
            overlap(&norm, "\u{0130}/f", "i/f"),
            Overlap::No,
            "{platform:?}: the dotted capital was folded onto plain `i`"
        );
        // And the spelling its own fold produces is not a claim at all: it
        // carries a combining mark, so it is refused by name for the same
        // reason the decomposed spelling above is. The two answers agree —
        // what the kernel will not compare, it will not accept either.
        assert_eq!(
            norm.normalize("i\u{0307}/f"),
            Err(AliasFault::NotNormalised),
            "{platform:?}: the fold's own output was accepted as a claim \
             while an identical spelling written by a caller was refused"
        );
    }
}

/// Neighbour 1, widened — the mark that makes the second spelling need not
/// be a Latin accent. `\u{0929}` is one scalar; `\u{0928}` followed by
/// `\u{093C}` is two, and they are the same letter. A rule that knows only
/// the accents of one script answers a silent `No` for every other, which is
/// the direction that puts two writers onto one file.
///
/// The rule is therefore the Unicode property, not a short list: a mark that
/// is the combining half of some canonical composition is a second spelling
/// waiting to happen, wherever in the repertoire it lives.
#[test]
fn a_decomposed_spelling_is_refused_whatever_script_its_mark_belongs_to() {
    for (composed, base, mark) in [
        ("\u{00C4}", "A", '\u{0308}'),        // Latin, combining diaeresis
        ("\u{0929}", "\u{0928}", '\u{093C}'), // Devanagari, nukta
        ("\u{1E36}", "L", '\u{0323}'),        // Latin, dot below
        ("\u{0401}", "\u{0415}", '\u{0308}'), // Cyrillic
    ] {
        let decomposed = format!("{base}{mark}/f");
        for platform in [
            PathPlatform::Windows,
            PathPlatform::Unix,
            PathPlatform::NotObserved,
        ] {
            let norm = at(platform);
            assert_eq!(
                norm.normalize(&decomposed),
                Err(AliasFault::NotNormalised),
                "{platform:?}: {decomposed:?} was accepted as a claim, so it \
                 would compare as a second file against {composed:?}"
            );
            assert!(
                norm.normalize(&format!("{composed}/f")).is_ok(),
                "{platform:?}: the composed spelling must stay an ordinary claim"
            );
        }
    }
}

/// And the refusal is not a blanket ban on marks: a mark that composes with
/// nothing cannot produce a second spelling of the same name, so a path
/// carrying one is an ordinary claim. Refusing those would make whole scripts
/// unclaimable to answer a question they do not raise.
#[test]
fn a_mark_that_composes_with_nothing_is_an_ordinary_claim() {
    for (mark, what) in [
        ('\u{0591}', "an accent that only ever stands alone"),
        ('\u{05B0}', "a vowel point"),
        ('\u{0650}', "a short-vowel mark"),
        ('\u{0483}', "an abbreviation mark"),
    ] {
        let raw = format!("\u{05D0}{mark}/f");
        let norm = at(PathPlatform::NotObserved);
        assert!(
            norm.normalize(&raw).is_ok(),
            "{what} ({mark:?}) made a normalised name unclaimable"
        );
    }
}
