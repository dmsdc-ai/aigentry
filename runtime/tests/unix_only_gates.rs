//! **A module that uses a Unix-only module must be Unix-only itself.**
//!
//! `attempt_store`, `host` and `writer` are declared under `#[cfg(unix)]`:
//! they rest on `0700` modes, `O_EXCL` creation and `fsync` of a file and its
//! parent directory. A module declared without that gate but reaching into
//! one of them does not fail on Windows at *its own* call site — it fails the
//! whole crate, so a Windows job gets no library, no test binary and no
//! answer, where what it should get is an honest `unknown_op` for the few
//! names that need a journal.
//!
//! This case reads the declarations out of `lib.rs` and the uses out of the
//! module files, so the rule holds for modules added later without anybody
//! remembering it. Nothing here builds for Windows: that is the hosted
//! Windows leg's job, and this is the part that can be checked anywhere.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

fn src_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("src")
}

fn read(name: &str) -> String {
    std::fs::read_to_string(src_dir().join(format!("{name}.rs"))).expect("module is readable")
}

/// `(gated, ungated)` module names, as `lib.rs` declares them.
fn declarations() -> (BTreeSet<String>, BTreeSet<String>) {
    let lib = read("lib");
    let (mut gated, mut ungated) = (BTreeSet::new(), BTreeSet::new());
    let mut unix_pending = false;
    for line in lib.lines().map(str::trim) {
        if line == "#[cfg(unix)]" {
            unix_pending = true;
            continue;
        }
        if let Some(rest) = line.strip_prefix("pub mod ").or(line.strip_prefix("mod ")) {
            let name = rest.trim_end_matches(';').to_string();
            if unix_pending {
                gated.insert(name);
            } else {
                ungated.insert(name);
            }
            unix_pending = false;
            continue;
        }
        // Attributes between the gate and the declaration keep it pending;
        // anything else is a new item and the gate was not for a module.
        if !line.starts_with("#[") && !line.starts_with("///") && !line.is_empty() {
            unix_pending = false;
        }
    }
    (gated, ungated)
}

/// Where one line of a module sits, for the only two questions that matter:
/// does it reach Windows at all, and is it already excused by a gate of its
/// own.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Region {
    /// Compiled into the library on every target. A Unix-only reach here is a
    /// build failure for the whole crate.
    Always,
    /// Inside a `#[cfg(unix)]` or `#[cfg(not(unix))]` item: the compiler has
    /// already been told, so nothing is owed.
    PlatformGated,
    /// Inside `#[cfg(test)]`. Does not break `cargo build` on Windows, but
    /// does break `cargo test` there, which is a different and smaller debt.
    TestOnly,
}

/// Classify every line of a module by the innermost item gate around it.
///
/// Brace depth, not indentation: an attribute applies to the item that opens
/// next, and that item ends when its own brace closes. Counting indentation,
/// or ending a region at the first line starting with `}`, would mis-scope a
/// nested block and silently excuse a line that is not excused.
fn regions(source: &str) -> Vec<Region> {
    let mut out = Vec::new();
    // (depth at which the region was opened, region)
    let mut stack: Vec<(i32, Region)> = Vec::new();
    let mut depth = 0i32;
    let mut pending: Option<Region> = None;
    for line in source.lines() {
        let text = line.trim();
        // A pending gate covers the item's own opening line too, not just its
        // body: `#[cfg(unix)]` on the line above `impl … for Journal {` excuses
        // the `impl` line, which is where the Unix-only type is named.
        let here = pending
            .or_else(|| stack.last().map(|(_, r)| *r))
            .unwrap_or(Region::Always);
        out.push(here);
        if text.starts_with("//") {
            continue;
        }
        if let Some(region) = gate_of(text) {
            // A line may carry both, e.g. `cfg(all(test, unix))`; the stronger
            // excuse wins, because the compiler applies both.
            pending = Some(match (pending, region) {
                (Some(Region::PlatformGated), _) | (_, Region::PlatformGated) => {
                    Region::PlatformGated
                }
                _ => region,
            });
            continue;
        }
        // Another attribute of the same item: the gate is still waiting for
        // the item itself. `#[cfg(unix)]` above `#[test]` gates the case, and
        // reading the `#[test]` as the item would hand the body back to the
        // enclosing region and call a gated case an ungated one.
        if text.starts_with("#[") {
            continue;
        }
        let opens = text.matches('{').count() as i32 - text.matches('}').count() as i32;
        if opens > 0 {
            if let Some(region) = pending.take() {
                stack.push((depth, region));
            }
        } else if text.ends_with(';') || text.contains('{') {
            // A one-line item: `#[cfg(unix)] use x;`, or one that opens and
            // closes on the same line (`impl Lock for Journal {}`), which
            // leaves `opens == 0`. Either way it is already classified above
            // and the gate ends with it; leaving it pending would hand the
            // excuse to the next item and read an ungated reach as gated
            // (a false negative, the direction that matters).
            pending = None;
        }
        // Otherwise the item has not opened yet — a signature wrapped over
        // several lines is still the same item, and the gate waits for its
        // brace. Dropping it here would leave the body ungated and the
        // return type, where the Unix-only name usually sits, with it.
        depth += opens;
        while let Some((opened_at, _)) = stack.last() {
            if depth <= *opened_at {
                stack.pop();
            } else {
                break;
            }
        }
    }
    out
}

/// The region an attribute line opens, if it opens one.
fn gate_of(text: &str) -> Option<Region> {
    if !text.starts_with("#[cfg") && !text.starts_with("#![cfg") {
        return None;
    }
    // `not(unix)` counts as platform-gated: it is the Windows half, and the
    // crate has one already (`roots.rs`'s second `to_stat`).
    if text.contains("unix") || text.contains("windows") {
        return Some(Region::PlatformGated);
    }
    if text.contains("test") {
        return Some(Region::TestOnly);
    }
    None
}

/// The Unix-only surface, by name. Each entry is a thing that does not exist
/// or does not mean the same on Windows, so a use of it in [`Region::Always`]
/// code is a build failure for the whole crate.
const UNIX_ONLY_API: &[&str] = &[
    "std::os::unix",
    "libc::",
    "O_NOFOLLOW",
    "from_mode(",
    "set_mode(",
    "PermissionsExt",
    "MetadataExt",
    "OpenOptionsExt",
    "/dev/null",
];

/// One finding: what was reached, from where, and in which region.
struct Reach {
    module: String,
    line: usize,
    what: String,
    region: Region,
}

fn scan(module: &str, source: &str, gated_modules: &BTreeSet<String>) -> Vec<Reach> {
    let regions = regions(source);
    let mut found = Vec::new();
    for (index, raw) in source.lines().enumerate() {
        let text = raw.trim_start();
        if text.starts_with("//") {
            continue; // a thing named in prose is not a use of it
        }
        let region = regions[index];
        let mut hit = |what: String| {
            found.push(Reach {
                module: module.to_string(),
                line: index + 1,
                what,
                region,
            });
        };
        for unix_only in gated_modules {
            if text.contains(&format!("crate::{unix_only}::")) {
                hit(format!("crate::{unix_only}"));
            }
        }
        for api in UNIX_ONLY_API {
            if text.contains(api) {
                hit((*api).to_string());
            }
        }
    }
    found
}

fn all_reaches() -> Vec<Reach> {
    let (gated, ungated) = declarations();
    assert!(
        gated.contains("attempt_store"),
        "the gated set is read from lib.rs and must include the journal: {gated:?}"
    );
    let mut found = Vec::new();
    for module in &ungated {
        let path = src_dir().join(format!("{module}.rs"));
        if !path.exists() {
            continue; // a directory module; none today
        }
        found.extend(scan(module, &read(module), &gated));
    }
    found
}

#[test]
fn no_always_compiled_line_reaches_a_unix_only_thing() {
    // The build rule, and it has no exception list: one such line and a
    // Windows job gets no library, no test binary and no answer at all —
    // not for the few names that need a journal, but for everything.
    let offences: Vec<String> = all_reaches()
        .iter()
        .filter(|r| r.region == Region::Always)
        .map(|r| format!("{}:{} reaches {}", r.module, r.line, r.what))
        .collect();
    assert!(
        offences.is_empty(),
        "each of these fails the whole crate on Windows, not just itself. Gate the \
         item, or split the type so the platform-neutral part is always compiled \
         (`attempt_dispatch` is the worked example): {offences:#?}"
    );
}

#[test]
fn the_test_only_debt_is_named_and_only_shrinks() {
    // A smaller debt than the one above and a real one: these compile for
    // `cargo build` on Windows but not for `cargo test`, so the hosted leg
    // gets a library it cannot exercise. Listed by name so the distance left
    // is always the real one — an entry that stops being true must go.
    // Re-measured on this tree rather than inherited from the port's base:
    // the set is empty here too.
    // Empty, and it stays empty: a new reach is gated at the item, not added
    // here. The assertion below runs both ways whatever the length, so an
    // entry added back has to be true, and one that stops being true has to
    // go.
    const TEST_ONLY_UNIX_REACHES: &[&str] = &[];

    let mut seen: BTreeSet<String> = BTreeSet::new();
    for reach in all_reaches() {
        if reach.region == Region::TestOnly {
            seen.insert(format!("{} reaches {}", reach.module, reach.what));
        }
    }
    let unexpected: Vec<_> = seen
        .iter()
        .filter(|s| !TEST_ONLY_UNIX_REACHES.contains(&s.as_str()))
        .collect();
    assert!(
        unexpected.is_empty(),
        "new Unix-only reaches in test code — gate the item `#[cfg(unix)]` rather \
         than adding it here: {unexpected:#?}"
    );
    for known in TEST_ONLY_UNIX_REACHES {
        assert!(
            seen.contains(*known),
            "`{known}` is fixed — delete it from the list rather than leaving a \
             stale exception standing"
        );
    }
}

#[test]
fn every_unix_only_op_name_has_a_platform_answer() {
    // On a target without the journal the gated names fall through to
    // `unknown_op`, which reads as a typo: the caller cannot tell "no such op"
    // from "this op, not here", and the two need different handling — one is a
    // client bug, the other is a platform fact. Every name that is routed under
    // a gate must therefore also be answered under `not(unix)`.
    //
    // Source-level, because the answer itself cannot be observed without a
    // Windows build: this checks that the arm exists and covers every name.
    let (gated_names, answered) = arm_names(&read("lib"));
    assert!(
        !gated_names.is_empty(),
        "no gated op arm found; this case is reading lib.rs wrongly"
    );
    let unanswered: Vec<_> = gated_names.difference(&answered).collect();
    assert!(
        unanswered.is_empty(),
        "these op names are routed on Unix and answer `unknown_op` elsewhere, which \
         reads as a typo. Add them to the `not(unix)` arm: {unanswered:#?}"
    );
}

/// The op names of each platform-gated match arm, as `(routed_on_unix,
/// answered_off_unix)`.
///
/// Read arm by arm rather than line by line: a pattern may be wrapped over
/// several lines, and the gate belongs to the whole arm, not to the line that
/// happens to carry the first name.
fn arm_names(lib: &str) -> (BTreeSet<String>, BTreeSet<String>) {
    let (mut routed, mut answered) = (BTreeSet::new(), BTreeSet::new());
    let mut gate: Option<&str> = None;
    let mut arm = String::new();
    for raw in lib.lines() {
        let text = raw.trim();
        if text.starts_with("//") {
            continue;
        }
        if text == "#[cfg(unix)]" || text == "#[cfg(not(unix))]" {
            gate = Some(if text.contains("not") { "off" } else { "on" });
            arm.clear();
            continue;
        }
        let Some(which) = gate else { continue };
        arm.push_str(text);
        arm.push(' ');
        // The arm ends at its `=>`; everything before it is the pattern.
        let Some((pattern, body)) = arm.split_once("=>") else {
            continue;
        };
        let names = pattern.split('"').skip(1).step_by(2).map(str::to_string);
        // A match arm's pattern is op names and nothing else. Without this
        // check a gated `fn` whose body happens to contain a `=>` is read as
        // an arm and its string literals as op names.
        let is_arm = pattern
            .split('"')
            .step_by(2)
            .all(|between| between.trim().chars().all(|c| c == '|'));
        if !is_arm {
            gate = None;
            arm.clear();
            continue;
        }
        // Any call shape, not just `_op::dispatch(`. An arm whose body calls
        // `handle`, `observe` or anything else serves the name just as much,
        // and matching one spelling let the others past this case unseen.
        if which == "on" && body.contains('(') {
            routed.extend(names);
        } else if which == "off" && body.contains("op_not_available_on_platform") {
            answered.extend(names);
        }
        gate = None;
        arm.clear();
    }
    (routed, answered)
}

/// Every integration test that names a Unix-only module says so in its own
/// header.
///
/// The reach ratchet above reads `src/` only, so the one thing it could not
/// see was the test leg itself: an ungated file in `tests/` that imports a
/// `#[cfg(unix)]` module fails to compile on Windows exactly as a `src`
/// module would, and the suite built to catch that class was blind to half
/// of it. A whole-file `#![cfg(unix)]` is the honest gate here — the file is
/// *about* the journal — and it keeps every case running on unix.
#[test]
fn every_test_file_that_names_a_unix_only_module_is_gated_as_one() {
    let (gated, _) = declarations();
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests");
    let mut ungated: Vec<String> = Vec::new();
    for entry in std::fs::read_dir(&dir).expect("the tests directory is readable") {
        let path = entry.expect("a directory entry").path();
        if path.extension().and_then(|e| e.to_str()) != Some("rs") {
            continue;
        }
        let source = std::fs::read_to_string(&path).expect("test file is readable");
        // Comments are dropped first, so a module merely *named in prose* is
        // not read as an import of it.
        let code: String = source
            .lines()
            .map(str::trim_start)
            .filter(|line| !line.starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        if source.contains("#![cfg(unix)]") {
            continue;
        }
        let named: Vec<&String> = gated
            .iter()
            .filter(|m| {
                code.contains(&format!("aigentry_runtime::{m}::"))
                    || code.contains(&format!("aigentry_runtime::{m};"))
                    || code.contains(&format!("aigentry_runtime::{m},"))
                    || code.contains(&format!("aigentry_runtime::{m}}}"))
                    || code.contains(&format!("aigentry_runtime::{m} "))
            })
            .collect();
        if !named.is_empty() {
            let file = path.file_name().expect("a file name").to_string_lossy();
            ungated.push(format!("{file} names {named:?}"));
        }
    }
    ungated.sort();
    assert!(
        ungated.is_empty(),
        "these test files name a Unix-only module and carry no `#![cfg(unix)]` \
         header, so the whole test leg fails to build off Unix: {ungated:#?}"
    );
}

/// **A gate ends with the item it was written on.** A one-line gated
/// item that balances its braces (`#[cfg(unix)] impl X for Y {}`) neither
/// opens a region nor ends with `;`, so a gate left pending leaks onto the
/// next item and an ungated reach is read as gated — a false negative, the
/// direction that matters.
#[test]
fn a_one_line_gated_item_does_not_leak_its_gate_onto_the_next_line() {
    let source = concat!(
        "#[cfg(unix)]\n",
        "impl Lock for Journal {}\n",
        "fn ungated() -> writer::Handle {\n",
        "    todo!()\n",
        "}\n",
    );
    let regions = regions(source);
    assert_eq!(
        regions[1],
        Region::PlatformGated,
        "the gated item itself is gated"
    );
    assert_eq!(
        regions[2],
        Region::Always,
        "the line after it is not: the gate ended with its item, but it leaked"
    );
}
