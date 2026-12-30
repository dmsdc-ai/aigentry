//! Makes a private scratch root for a test, already in its canonical form.
//!
//! The product refuses a root that is not its own canonical form: the journal
//! in `attempt_store` and the lease in `writer` both do. Neither guard is
//! relaxed here, and `scratch_path_guards.rs` hands each of them a root that it
//! has to refuse.
//!
//! On macOS the system temp directory is reached through `/var`, a symlink to
//! `/private/var`. A root built from `std::env::temp_dir()` alone is therefore
//! not canonical there, and a case that passes it on is refused before it
//! begins. So a test takes its root from here, where the path is resolved.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

#[cfg(unix)]
use std::os::unix::fs::DirBuilderExt;

/// A private scratch root (0700 on Unix), canonical, created under
/// `AIGENTRY_SAFE_SCRATCH` or the system temp directory.
///
/// The directory is created before it is canonicalised, because
/// `fs::canonicalize` resolves only a path that exists; the returned path is
/// therefore the resolved form of a directory this call just made.
pub fn scratch_root(label: &str) -> PathBuf {
    let base = std::env::var_os("AIGENTRY_SAFE_SCRATCH")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);

    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(&base).expect("scratch base");

    // The name carries this process and a per-process counter. With a fixed
    // label alone a second run would collide with the leftovers of the first,
    // and that would be read as the failure a collision is meant to show.
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let path = base.join(format!(
        "{label}-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let mut builder = fs::DirBuilder::new();
    // One shot: a directory that already exists is an error. This is the
    // default, written out so that `mut` is also needed where `mode` is not.
    builder.recursive(false);
    #[cfg(unix)]
    builder.mode(0o700);
    builder
        .create(&path)
        .expect("a fresh root must not already exist");

    fs::canonicalize(&path).expect("a directory just created must canonicalise")
}
