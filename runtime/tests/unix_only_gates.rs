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

/// Strip comments, so a module *named in prose* is not read as a use of it.
fn code_only(source: &str) -> String {
    source
        .lines()
        .map(str::trim_start)
        .filter(|line| !line.starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n")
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

#[test]
fn no_ungated_module_reaches_into_a_unix_only_one() {
    let (gated, ungated) = declarations();
    assert!(
        gated.contains("attempt_store"),
        "the gated set is read from lib.rs and must include the journal: {gated:?}"
    );

    // **Two known exceptions, named rather than hidden.** Both are the port
    // layer, not ops: `provider` declares the journal port and names
    // `attempt_store::Dispatch` in a non-Unix stub (`:769-770`), and
    // `session_client` reads the same enum when deciding whether an action
    // may have left (`:1460-1462`). Gating either would take the port and the
    // session client off Windows with them, which is a wider decision than a
    // gate and belongs with the platform work. Until that lands the crate
    // still does not build on Windows — this list is the remaining distance,
    // and it may only ever shrink.
    const PORT_LAYER_STILL_UNGATED: &[&str] = &[
        "provider uses attempt_store",
        "session_client uses attempt_store",
    ];

    let mut offences = Vec::new();
    for module in &ungated {
        let path = src_dir().join(format!("{module}.rs"));
        if !path.exists() {
            continue; // a directory module; none today
        }
        let body = code_only(&read(module));
        for unix_only in &gated {
            if body.contains(&format!("crate::{unix_only}::"))
                || body.contains(&format!("use crate::{unix_only}"))
            {
                offences.push(format!("{module} uses {unix_only}"));
            }
        }
    }
    let unexpected: Vec<_> = offences
        .iter()
        .filter(|o| !PORT_LAYER_STILL_UNGATED.contains(&o.as_str()))
        .collect();
    assert!(
        unexpected.is_empty(),
        "each of these is a Windows build failure for the whole crate, not for \
         itself: {unexpected:?}"
    );
    // And the exception list is not a place to park new ones: an entry that
    // stops being true must go, so the distance left is always the real one.
    for known in PORT_LAYER_STILL_UNGATED {
        assert!(
            offences.iter().any(|o| o == known),
            "{known} is fixed — delete it from the list rather than leaving a \
             stale exception standing"
        );
    }
}
