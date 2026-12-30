//! A scratch root is its own canonical form when a test gets it.
//!
//! The product refuses a root that is not, deliberately: the journal in
//! `attempt_store` and the lease in `writer` both do. On macOS the system temp
//! directory is reached through `/var`, a symlink to `/private/var`, so a root
//! built from it alone is refused before the case begins.
//!
//! This file holds the one case that names no runtime module, so it builds on
//! every platform. The two cases that reach into `attempt_store` and `writer`
//! live in `scratch_path_guards.rs`, which carries a whole-file `cfg(unix)`
//! header: `unix_only_gates.rs` requires that of any test file naming a
//! Unix-only module.

use std::fs;

#[path = "support/scratch.rs"]
mod scratch;

#[test]
fn scratch_root_is_its_own_canonical_form() {
    let p = scratch::scratch_root("u275-canonical");
    assert_eq!(
        p,
        fs::canonicalize(&p).expect("a directory just created must canonicalise"),
        "the scratch root handed to a test is not its own canonical form, so \
         every case using it is refused before it begins"
    );
}
