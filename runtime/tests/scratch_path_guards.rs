//! The two canonical-root guards, reached on purpose.
//!
//! A suite that takes its root from `support/scratch.rs` hands over a
//! canonical one, so it never reaches the product's refusal of any other.
//! These two cases hand a non-canonical root over deliberately, one to the
//! journal and one to the lease, and each has to be refused for that reason.
//!
//! **Whole-file `cfg(unix)`**, not per-item: both cases name a module that is
//! Unix-only, and `unix_only_gates.rs` requires a file naming one to be gated
//! as one. A per-item gate leaves the `use` line to be compiled off Unix,
//! where the module does not exist.
#![cfg(unix)]

use std::fs;
use std::path::PathBuf;

use aigentry_runtime::attempt_store::{Journal, JournalError};
use aigentry_runtime::writer::{acquire, Cancel, LeaseError, Purpose};

#[path = "support/scratch.rs"]
mod scratch;

// The guard in the *journal*.
#[test]
fn the_canonical_guard_still_refuses_a_symlinked_root() {
    // A root that is a real directory reached through a symlinked *ancestor*
    // — exactly the shape macOS has, where `/var` links to `/private/var` and
    // the leaf is an ordinary directory. The leaf must not itself be a
    // symlink: that is refused by a different and earlier guard ("is a
    // symlink"), and catching that one would say nothing about this one.
    let real = scratch::scratch_root("u275-guard-real");
    // Named off the root, which already carries this process and a counter,
    // so the case is re-runnable and a genuine collision is still an error.
    let name = real
        .file_name()
        .expect("a name")
        .to_string_lossy()
        .into_owned();
    let through: PathBuf = real.with_file_name(format!("{name}-link"));
    std::os::unix::fs::symlink(&real, &through).expect("symlink");
    // 0700, like every other root here: the ownership guard is checked before
    // the canonical one, and a lax leaf would be refused for that instead.
    let mut builder = fs::DirBuilder::new();
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(real.join("leaf")).expect("leaf");
    let link = through.join("leaf");

    assert_ne!(
        link,
        fs::canonicalize(&link).expect("canonicalise"),
        "the fixture is not actually non-canonical, so this proves nothing"
    );

    // Refused *for being non-canonical*, in the product's own words. Any
    // `InvalidRoot` would not do: a root can be refused for several reasons
    // and only one of them is the guard this case exists to protect.
    match Journal::open(&link) {
        Err(JournalError::InvalidRoot(why)) => assert_eq!(
            why, "is not already canonical",
            "a symlinked root was refused, but not for being non-canonical"
        ),
        other => panic!("a symlinked root was not refused: {other:?}"),
    }
}

// The same guard in the *lease*. Handing over canonical roots is right, but it
// must not be the only thing standing between the product and a silent
// weakening: a suite that never passes any other root cannot notice when this
// refusal goes away. So this case passes a non-canonical one on purpose.
#[test]
fn the_leases_canonical_guard_still_refuses_a_symlinked_root() {
    let real = scratch::scratch_root("u275b-lease-real");
    let name = real
        .file_name()
        .expect("a name")
        .to_string_lossy()
        .into_owned();
    let through: PathBuf = real.with_file_name(format!("{name}-link"));
    std::os::unix::fs::symlink(&real, &through).expect("symlink");
    // 0700: the lease checks the mode before it checks canonicality, so a lax
    // leaf would be refused for the wrong reason and prove nothing.
    let mut builder = fs::DirBuilder::new();
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(real.join("leaf")).expect("leaf");
    let link = through.join("leaf");

    assert_ne!(
        link,
        fs::canonicalize(&link).expect("canonicalise"),
        "the fixture is not actually non-canonical, so this proves nothing"
    );

    let cancel = Cancel::new();
    match acquire(&link, Purpose::Write, &cancel) {
        Err(LeaseError::InvalidTarget(why)) => assert_eq!(
            why, "the store path is not canonical",
            "a symlinked root was refused by the lease, but not for being non-canonical"
        ),
        other => panic!("the lease did not refuse a symlinked root: {other:?}"),
    }
}
