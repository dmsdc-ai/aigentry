//! G05 — a private, typed, local exclusive-writer lease for one canonical
//! store directory (task 1384).
//!
//! The existing coordinator excludes writers with a process-local `Map`
//! (`modules/tasks/store.mjs:227`) and a rename race (`:239`). That is real,
//! but it is not cross-process exclusion: two processes under the same owner
//! both believe they hold the store. This module supplies the missing half,
//! using the operating system's own advisory file lock through `std` only — no
//! external dependency, no daemon, no IPC format of our own.
//!
//! The lifecycle mirrors G05 exactly: unowned → acquired → validated → work →
//! ownership check immediately before publishing → durability confirmation →
//! release. It is a *lease*, not a writer: it performs no store operation and
//! writes no store data. The one file it creates is its own lock.
//!
//! Deliberate design decisions, each of which is a refusal to guess:
//!
//! * **No expiry, ever.** A holder is never evicted by a timeout, because a
//!   timeout cannot distinguish a dead holder from a slow one. The OS releases
//!   an advisory lock when the holding process dies, so a crash needs no
//!   policy at all and a live holder is never robbed.
//! * **No path resolution on the caller's behalf** (A04). A non-canonical or
//!   symlinked path is refused, not helpfully resolved: resolving it would mean
//!   locking a directory the caller did not name.
//! * **Identity is revalidated before every publish.** Validating a directory
//!   once and trusting the *name* afterwards is the alias bug; the held
//!   descriptor and the path must still denote the same object.
//! * **Mixed execution is refused, not assumed away.** Where an uncoordinated
//!   writer cannot be ruled out, recovery and migration are refused outright.
//!
//! What it does NOT establish is recorded in `Writer.md`, and the short version
//! is: the lock is *advisory*. A writer that never asks for the lease is not
//! stopped by it, and this module cannot make that writer cooperate.

#![forbid(unsafe_code)]

use std::cell::Cell;
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

/// The lock file this lease owns inside a store directory. The existing JS
/// reader enumerates only `change-*` / `checkpoint-*`, and recovery sweeps only
/// `.stage-*`, so this name is inert to both.
pub const LOCK_NAME: &str = ".lease";

/// Marker proving every writer of this store since initialisation came through
/// a lease. Its absence means mixed execution cannot be ruled out.
pub const MARKER_NAME: &str = ".lease-v1";

/// Why a lease was refused, or why a held lease may no longer be used.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LeaseError {
    /// Another holder owns the store. Final for this attempt: never broken by
    /// a timeout, so a live holder is never evicted.
    Busy,
    /// This process already holds a lease on the same canonical store.
    Reentrant,
    /// The target is not a usable private store directory.
    InvalidTarget(&'static str),
    /// The target exists but is not confirmably owned by this user.
    UnconfirmedOwnership,
    /// Exclusion cannot be claimed because uncoordinated writers are possible.
    MixedWritersUnsupported,
    /// Ownership was lost before the caller published. Nothing was committed.
    OwnershipLost(&'static str),
    /// A publish was started and its outcome is unknown. Neither a success nor
    /// a failure: this is G06's question, not an answer.
    CommitUncertain,
    /// The caller cancelled. A cancelled wait never proceeds to execution.
    Canceled,
    /// An OS error, reduced to its kind so no path is carried.
    Io(std::io::ErrorKind),
}

/// What the lease is being taken for. Recovery and migration demand a store
/// that was coordinated from the start; an ordinary write does not.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    Write,
    Compact,
    Backup,
    Recover,
    Migrate,
}

impl Purpose {
    /// True when mixed execution with an uncoordinated writer would invalidate
    /// the operation outright (G05: migration and recovery are not permitted
    /// where exclusion cannot be guaranteed).
    pub fn demands_coordinated_history(self) -> bool {
        matches!(self, Purpose::Recover | Purpose::Migrate)
    }
}

/// Caller-owned cancellation. The lease only ever reads it.
#[derive(Debug, Default)]
pub struct Cancel(AtomicBool);

impl Cancel {
    pub fn new() -> Self {
        Self(AtomicBool::new(false))
    }
    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
    pub fn is_canceled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// Process-wide generation counter, so two leases taken in sequence by this
/// process are never confused for one another.
static GENERATION: AtomicU64 = AtomicU64::new(1);

/// Identity of one lease: who issued it, which generation, and whether it has
/// been released. Versioned separately from the store data schema.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LeaseId {
    pub contract: u32,
    pub pid: u32,
    pub generation: u64,
}

/// The contract version of [`LeaseId`]. Not the store schema version.
pub const LEASE_CONTRACT: u32 = 1;

/// The filesystem identity of one object: what a name must still denote for
/// the lease to remain valid. A path is a name; this is the object.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct Identity {
    dev: u64,
    ino: u64,
}

impl Identity {
    fn of(meta: &fs::Metadata) -> Self {
        Self {
            dev: meta.dev(),
            ino: meta.ino(),
        }
    }
}

/// Canonical stores this process already leases, by identity rather than by
/// path text, so two spellings of one directory cannot both be taken.
static HELD: Mutex<Option<HashSet<Identity>>> = Mutex::new(None);

/// Register `identity` as leased by this process, or report re-entry.
/// A poisoned registry is treated as unknown state and refuses, rather than
/// guessing that nothing is held.
fn claim(identity: Identity) -> Result<(), LeaseError> {
    let mut guard = HELD
        .lock()
        .map_err(|_| LeaseError::OwnershipLost("the lease registry is poisoned"))?;
    let held = guard.get_or_insert_with(HashSet::new);
    if !held.insert(identity) {
        return Err(LeaseError::Reentrant);
    }
    Ok(())
}

fn disclaim(identity: Identity) {
    if let Ok(mut guard) = HELD.lock() {
        if let Some(held) = guard.as_mut() {
            held.remove(&identity);
        }
    }
}

/// A held exclusive lease over one canonical store directory.
#[derive(Debug)]
pub struct StoreLease {
    root: PathBuf,
    id: LeaseId,
    /// The locked descriptor. The lock lives as long as this file is open, so
    /// the lease's validity is the descriptor's existence, not a record we keep.
    lock: File,
    /// Identity of the store root as validated at acquisition.
    root_identity: Identity,
    /// Identity of our own lock file as created at acquisition.
    lock_identity: Identity,
    /// Once ownership is known lost it stays lost: a later check never reports
    /// a recovered lease.
    lost: Cell<Option<&'static str>>,
    released: bool,
}

/// Permission to perform exactly one publish, issued immediately after a
/// successful pre-publish ownership check.
#[derive(Debug)]
pub struct PublishPermit<'a> {
    lease: &'a StoreLease,
}

fn io(error: std::io::Error) -> LeaseError {
    LeaseError::Io(error.kind())
}

/// Validate that `root` names a usable private store directory, and return the
/// object it currently denotes.
///
/// Nothing here is resolved on the caller's behalf: a symlink, an alias, a
/// relative path or a non-canonical spelling is refused. Resolving one would
/// mean locking a directory the caller never named, which is precisely the
/// confusion A04 forbids. Equally, nothing is created — a read-shaped check
/// never brings a store into being.
fn validate_root(root: &Path) -> Result<Identity, LeaseError> {
    if !root.is_absolute() {
        return Err(LeaseError::InvalidTarget("the store path is not absolute"));
    }
    // `symlink_metadata` does not follow the final component, so a symlinked
    // store path is seen as a symlink instead of as the directory behind it.
    let meta = fs::symlink_metadata(root).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => {
            LeaseError::InvalidTarget("the store directory does not exist")
        }
        std::io::ErrorKind::PermissionDenied => {
            LeaseError::InvalidTarget("the store path is not readable")
        }
        _ => io(error),
    })?;
    if meta.file_type().is_symlink() {
        return Err(LeaseError::InvalidTarget("the store path is a symlink"));
    }
    if !meta.is_dir() {
        return Err(LeaseError::InvalidTarget(
            "the store path is not a directory",
        ));
    }
    if meta.permissions().mode() & 0o777 != 0o700 {
        return Err(LeaseError::InvalidTarget(
            "the store directory is not owner-only 0700",
        ));
    }
    // The caller must hand over an already-canonical path. Comparing the
    // resolved form to the given one catches `..` detours and any parent
    // component that is itself a link.
    let canonical = fs::canonicalize(root).map_err(io)?;
    if canonical != root {
        return Err(LeaseError::InvalidTarget("the store path is not canonical"));
    }
    Ok(Identity::of(&meta))
}

/// Does this store carry proof that every writer so far came through a lease?
fn is_coordinated(root: &Path) -> Result<bool, LeaseError> {
    match fs::symlink_metadata(root.join(MARKER_NAME)) {
        Ok(meta) => Ok(meta.is_file() && !meta.file_type().is_symlink()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(io(error)),
    }
}

/// Acquire the exclusive lease for one canonical store directory.
///
/// Returns [`LeaseError::Busy`] when another holder — in this process or any
/// other — owns it. That answer is final for this attempt: there is no wait
/// loop, no retry schedule and no expiry, so no caller can be starved by one
/// and no live holder can be evicted by one. A caller that wants to wait
/// decides that itself, and re-enters through a fresh `acquire`.
pub fn acquire(root: &Path, purpose: Purpose, cancel: &Cancel) -> Result<StoreLease, LeaseError> {
    // Before anything is looked at or created: a cancelled request must leave
    // the store untouched and must never proceed into execution (G05-R).
    if cancel.is_canceled() {
        return Err(LeaseError::Canceled);
    }

    let root_identity = validate_root(root)?;

    // Where an uncoordinated writer cannot be excluded, the operations whose
    // correctness depends on exclusion are refused rather than attempted.
    if purpose.demands_coordinated_history() && !is_coordinated(root)? {
        return Err(LeaseError::MixedWritersUnsupported);
    }

    // Identity, not path text: `/store` and `/store/.` must not both be taken.
    claim(root_identity)?;
    let lease = acquire_locked(root, root_identity, cancel);
    if lease.is_err() {
        disclaim(root_identity);
    }
    lease
}

/// The part of acquisition that can fail after the process-local claim is
/// registered, split out so the claim is released on every failure path.
fn acquire_locked(
    root: &Path,
    root_identity: Identity,
    cancel: &Cancel,
) -> Result<StoreLease, LeaseError> {
    // The only file this module ever creates, and only inside the directory
    // the caller named. `.lease` is inert to the existing reader, which
    // enumerates `change-*` / `checkpoint-*`, and to recovery, which sweeps
    // `.stage-*`.
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(root.join(LOCK_NAME))
        .map_err(io)?;

    let lock_meta = lock.metadata().map_err(io)?;
    // Our own fresh file is owned by this effective user, so comparing the
    // directory's owner to it confirms the store really is ours — without
    // reading any environment or calling out of `std`.
    if lock_meta.uid() != root_uid(root)? {
        return Err(LeaseError::UnconfirmedOwnership);
    }

    match lock.try_lock() {
        Ok(()) => {}
        Err(std::fs::TryLockError::WouldBlock) => return Err(LeaseError::Busy),
        Err(std::fs::TryLockError::Error(error)) => return Err(io(error)),
    }

    // Holding the lock is not the end of the check. A cancellation that landed
    // while we were acquiring must not turn into execution: the lock is given
    // straight back.
    if cancel.is_canceled() {
        let _ = lock.unlock();
        return Err(LeaseError::Canceled);
    }

    // The directory may have been replaced between validation and locking, in
    // which case we are holding a lock on a store nobody is using.
    let now = fs::symlink_metadata(root).map_err(io)?;
    if Identity::of(&now) != root_identity {
        let _ = lock.unlock();
        return Err(LeaseError::OwnershipLost(
            "the store directory changed during acquisition",
        ));
    }

    Ok(StoreLease {
        root: root.to_path_buf(),
        id: LeaseId {
            contract: LEASE_CONTRACT,
            pid: std::process::id(),
            generation: GENERATION.fetch_add(1, Ordering::SeqCst),
        },
        lock,
        root_identity,
        lock_identity: Identity::of(&lock_meta),
        lost: Cell::new(None),
        released: false,
    })
}

/// Owner of the store directory as it stands right now.
fn root_uid(root: &Path) -> Result<u32, LeaseError> {
    Ok(fs::symlink_metadata(root).map_err(io)?.uid())
}

impl StoreLease {
    pub fn id(&self) -> LeaseId {
        self.id
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Still ours? Mirrors `lease.assertOwned()` in `modules/sync/journal.mjs`,
    /// which brackets every guarded operation with exactly this question.
    ///
    /// The lock itself cannot be taken from us while the descriptor is open, so
    /// what is actually re-checked is the thing that *can* change underneath a
    /// validated name: whether the path still denotes the object we locked.
    pub fn assert_owned(&self) -> Result<(), LeaseError> {
        if let Some(reason) = self.lost.get() {
            return Err(LeaseError::OwnershipLost(reason));
        }
        if self.released {
            return self.lose("the lease was already released");
        }
        let root = match fs::symlink_metadata(&self.root) {
            Ok(meta) => meta,
            Err(_) => return self.lose("the store directory is no longer reachable"),
        };
        if Identity::of(&root) != self.root_identity {
            return self.lose("the store directory was replaced");
        }
        // Our lock file must still be the one we locked. If the name now
        // points at a different file, another writer's lock is not ours.
        let lock_now = match fs::symlink_metadata(self.root.join(LOCK_NAME)) {
            Ok(meta) => meta,
            Err(_) => return self.lose("the lock file was removed"),
        };
        if Identity::of(&lock_now) != self.lock_identity {
            return self.lose("the lock file was replaced");
        }
        Ok(())
    }

    /// Record an ownership loss once and for all, then report it.
    fn lose(&self, reason: &'static str) -> Result<(), LeaseError> {
        self.lost.set(Some(reason));
        Err(LeaseError::OwnershipLost(reason))
    }

    /// The ownership check G05 requires immediately before publication, and the
    /// only way to obtain permission to publish.
    ///
    /// This is the hinge of the whole contract: a caller cannot publish without
    /// a [`PublishPermit`], and a permit cannot exist without this check having
    /// just succeeded. An ownership loss here means nothing was committed.
    pub fn before_publish(&self) -> Result<PublishPermit<'_>, LeaseError> {
        self.assert_owned()?;
        Ok(PublishPermit { lease: self })
    }

    /// Release the lease: unlock, then stop claiming the store in this process.
    pub fn release(mut self) -> Result<(), LeaseError> {
        let outcome = self.lock.unlock().map_err(io);
        self.released = true;
        disclaim(self.root_identity);
        outcome
    }

    pub fn is_released(&self) -> bool {
        self.released
    }
}

impl Drop for StoreLease {
    /// A lease dropped without `release()` must not keep this process claiming
    /// the store. The OS lock goes with the descriptor either way.
    fn drop(&mut self) {
        if !self.released {
            let _ = self.lock.unlock();
            disclaim(self.root_identity);
        }
    }
}

impl PublishPermit<'_> {
    /// The caller published and durably confirmed it.
    ///
    /// The ownership check here runs *after* the write has gone out, so a loss
    /// discovered now cannot be reported as a plain failure: the publish may
    /// well have landed. The loss is real and the lease records it stickily,
    /// but the only honest answer from this position is
    /// [`LeaseError::CommitUncertain`] — G06's question, not an answer (M2 B2).
    ///
    /// A loss found *before* publishing stays [`LeaseError::OwnershipLost`]:
    /// that is the distinction this variant exists to preserve, and
    /// `before_publish` is where it is reported.
    pub fn committed(self) -> Result<(), LeaseError> {
        match self.lease.assert_owned() {
            Ok(()) => Ok(()),
            // Whichever way ownership went — marker removed, directory
            // replaced, lease released — the commit state is no longer
            // knowable from here, so all of them answer the same way.
            Err(LeaseError::OwnershipLost(_)) => Err(LeaseError::CommitUncertain),
            // Anything else is not an ownership verdict and is passed through
            // unchanged, so an I/O fault is not relabelled as uncertainty.
            Err(other) => Err(other),
        }
    }

    /// The caller started a publish and cannot tell whether it took effect.
    pub fn uncertain(self) -> LeaseError {
        LeaseError::CommitUncertain
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io;
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::fs::{symlink, DirBuilderExt, MetadataExt, PermissionsExt};
    use std::process::{Command, Stdio};

    /// Env var naming the role a re-executed test binary must play.
    const ROLE: &str = "AIGENTRY_WRITER_CHILD_ROLE";
    /// Env var naming the store directory a child must act on.
    const ROLE_DIR: &str = "AIGENTRY_WRITER_CHILD_DIR";

    /// Fixtures live under `out/` only — never in a shared temp directory and
    /// never under any home. Each case gets a fresh, owner-only directory.
    fn fixture(name: &str) -> PathBuf {
        try_fixture(name).expect("fixture directory")
    }

    /// This test binary's own private scratch root, created once per process.
    ///
    /// It lives under an expressly supplied `AIGENTRY_SAFE_SCRATCH`, or else
    /// under this build's own target directory — never beside the sources,
    /// never in a shared temp directory and never under any home. Its name
    /// carries the pid, so two test binaries running at once cannot land on
    /// the same root and cannot disturb each other's fixtures.
    fn scratch_root() -> PathBuf {
        static ROOT: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
        ROOT.get_or_init(|| create_scratch_root().expect("private scratch root"))
            .clone()
    }

    /// Create that root exclusively. Nothing already present is ever cleared:
    /// every directory here is *created*, so an occupied name — including one
    /// occupied by a symlink — is reported as occupied and a different name is
    /// tried. The attempt count is bounded and no attempt waits on anything.
    fn rejected(reason: &'static str) -> io::Error {
        io::Error::new(io::ErrorKind::InvalidInput, reason)
    }

    /// Check a caller-supplied base without changing it in any way.
    ///
    /// The override is the one path in here a caller controls, so it is
    /// validated rather than trusted — and when it is unsafe the answer is an
    /// error, never a quiet fall back to somewhere else. It is never created,
    /// never chmod'd and never removed: an existing directory keeps whatever
    /// mode its owner gave it, and privacy is obtained from the fresh child
    /// instead, which is created 0700 in one step.
    fn supplied_base(value: &std::ffi::OsStr) -> io::Result<PathBuf> {
        if value.is_empty() {
            return Err(rejected("AIGENTRY_SAFE_SCRATCH is empty"));
        }
        let base = PathBuf::from(value);
        if !base.is_absolute() {
            return Err(rejected("AIGENTRY_SAFE_SCRATCH must be an absolute path"));
        }
        // `symlink_metadata` does not follow: a link here could redirect every
        // fixture somewhere else entirely, so a link is refused as a link.
        let meta = fs::symlink_metadata(&base)?;
        if meta.file_type().is_symlink() {
            return Err(rejected("AIGENTRY_SAFE_SCRATCH is a symlink"));
        }
        if !meta.is_dir() {
            return Err(rejected("AIGENTRY_SAFE_SCRATCH is not a directory"));
        }
        Ok(base)
    }

    fn create_scratch_root() -> io::Result<PathBuf> {
        let base = match std::env::var_os("AIGENTRY_SAFE_SCRATCH") {
            Some(value) => supplied_base(&value)?,
            // `<target>/<profile>/deps/<binary>`: this build's own private
            // directory under `cargo test`. A relocated test binary has no
            // such ancestor, and then there is no override either, so the
            // suite stops with this error rather than guessing a location.
            None => {
                let base = std::env::current_exe()?
                    .ancestors()
                    .nth(3)
                    .ok_or_else(|| rejected("no build target directory above the test binary"))?
                    .join("writer-fixtures");
                // Ours to make; created private in one step, and left alone if
                // an earlier run of ours already made it.
                fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(&base)?;
                base
            }
        };
        let pid = std::process::id();
        for attempt in 0u32..64 {
            let dir = base.join(format!("run-{pid}-{attempt}"));
            // Exclusive *and* private at creation: the mode is applied by
            // `mkdir` itself, so there is no instant in which this directory
            // exists at a wider mode, and no `chmod` is ever issued.
            match fs::DirBuilder::new().mode(0o700).create(&dir) {
                Ok(()) => return fs::canonicalize(&dir),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
        Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "every candidate scratch root name is in use",
        ))
    }

    /// Claim one fixture directory inside this binary's scratch root.
    ///
    /// `create_dir`, not `create_dir_all` and never a removal: a name that is
    /// already taken is refused as taken, rather than being cleared and
    /// re-used. A symlink standing at the name is refused the same way, so no
    /// fixture can be redirected through one.
    fn try_fixture(name: &str) -> io::Result<PathBuf> {
        let dir = scratch_root().join(name);
        // Exclusive and private in one step, like the root above: `mkdir`
        // applies the mode, so no `chmod` follows and no wider-mode instant
        // exists. An occupied name — a directory or a symlink — is reported
        // occupied and is never cleared or reused.
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
        // Canonical from the start: the lease is handed resolved paths (A04).
        fs::canonicalize(&dir)
    }

    /// The path the fixtures used to be rooted at: a fixed, shared directory
    /// beside the crate, inside the project tree. Named here only so the suite
    /// can assert it is never created — nothing reads or removes it.
    fn legacy_project_root() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("the crate has a parent")
            .join("writer-fixtures")
    }

    #[test]
    fn fixtures_stay_out_of_the_project_tree() {
        let dir = fixture("x-hygiene-placement");
        let root = legacy_project_root();
        assert!(
            !dir.starts_with(&root),
            "a fixture was placed in the shared project directory: {dir:?}"
        );
        // Where the fixture *went* is the claim, not whether that directory
        // happens to exist: a checkout where some earlier run already created
        // it would otherwise fail this case for environmental reasons. So the
        // question asked is narrower and exactly the one that matters — this
        // process contributed nothing to it. Its contents are only read, never
        // removed: anything an earlier run left is someone else's evidence.
        let mine = format!("run-{}-", std::process::id());
        if let Ok(entries) = fs::read_dir(&root) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                assert!(
                    !name.starts_with(&mine),
                    "this run put {name:?} in the shared project directory: {root:?}"
                );
            }
        }
    }

    #[test]
    fn an_unsafe_scratch_override_is_refused_and_never_substituted() {
        let own = fixture("x-hygiene-override");
        let link_target = own.join("target");
        fs::create_dir(&link_target).expect("link target");
        let link = own.join("link");
        symlink(&link_target, &link).expect("symlink");
        let file = own.join("a-file");
        fs::write(&file, b"not a directory").expect("file");

        for (value, what) in [
            (std::ffi::OsString::from(""), "empty"),
            (std::ffi::OsString::from("relative-base"), "relative"),
            (link.clone().into_os_string(), "a symlink"),
            (file.clone().into_os_string(), "not a directory"),
        ] {
            let refused = supplied_base(&value);
            assert!(
                refused.is_err(),
                "{what} was accepted as a scratch base: {refused:?}"
            );
        }
        // Refused, not redirected: nothing was created behind the link.
        assert_eq!(
            fs::read_dir(&link_target)
                .expect("read link target")
                .count(),
            0,
            "a refused override still had something written through it"
        );
    }

    #[test]
    fn a_supplied_scratch_base_keeps_the_mode_its_owner_gave_it() {
        // A directory of this suite's own making, deliberately not 0700. It
        // stands in for a caller-supplied one: it must come back untouched,
        // because privacy here is the fresh child's business, not the base's.
        let own = fixture("x-hygiene-mode");
        let base = own.join("supplied");
        fs::DirBuilder::new()
            .mode(0o755)
            .create(&base)
            .expect("base");
        let before = fs::symlink_metadata(&base)
            .expect("before")
            .permissions()
            .mode()
            & 0o777;

        let accepted = supplied_base(base.as_os_str()).expect("an absolute real directory");

        let after = fs::symlink_metadata(&accepted)
            .expect("after")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(before, 0o755, "the fixture itself must start at 0755");
        assert_eq!(after, before, "a supplied base was chmod'd by the suite");
    }

    #[test]
    fn a_fixture_never_removes_something_that_is_already_there() {
        // A canary of this suite's own making, in this suite's own scratch —
        // never a pre-existing path belonging to anyone else. Standing where a
        // fixture is about to be asked for, it must survive: a helper that
        // clears its target by name would take an unrelated tree with it just
        // as readily when two runs, or two binaries, pick the same name.
        let planted = scratch_root().join("x-hygiene-canary");
        fs::create_dir(&planted).expect("plant the canary directory");
        let canary = planted.join("do-not-delete");
        fs::write(&canary, b"evidence").expect("plant the canary file");

        let refused = try_fixture("x-hygiene-canary");

        assert!(
            canary.exists(),
            "asking for a fixture destroyed a directory that was already there: {canary:?}"
        );
        let error = refused.expect_err("an occupied fixture name must not be taken over");
        assert_eq!(
            error.kind(),
            io::ErrorKind::AlreadyExists,
            "an occupied name is refused as occupied, not by some other failure: {error:?}"
        );
    }

    #[test]
    fn each_test_binary_gets_its_own_private_scratch() {
        let root = scratch_root();
        let meta = fs::symlink_metadata(&root).expect("the scratch root exists");
        assert!(
            meta.is_dir(),
            "the scratch root is a real directory, not a link"
        );
        assert_eq!(meta.permissions().mode() & 0o777, 0o700, "owner-only");
        // Two binaries running at once must not be able to pick the same root.
        let name = root
            .file_name()
            .expect("a named root")
            .to_string_lossy()
            .into_owned();
        assert!(
            name.contains(&std::process::id().to_string()),
            "the scratch root is not specific to this process: {name}"
        );
    }

    /// A store that carries the coordination marker, i.e. one whose every
    /// writer so far came through a lease.
    fn coordinated(name: &str) -> PathBuf {
        let dir = fixture(name);
        let marker = dir.join(MARKER_NAME);
        fs::write(&marker, b"lease-v1\n").expect("marker");
        fs::set_permissions(&marker, fs::Permissions::from_mode(0o600)).expect("0600");
        dir
    }

    /// One real committed-looking slot, so a fixture is not merely an empty dir.
    fn with_slot(dir: &Path) {
        let slot = dir.join("change-1");
        fs::create_dir_all(&slot).expect("slot");
        fs::set_permissions(&slot, fs::Permissions::from_mode(0o700)).expect("0700");
        fs::write(slot.join("entry"), b"{\"changeId\":\"c1\"}").expect("entry");
    }

    /// Run this very test binary again as a child process playing `role`, and
    /// return the single line it printed. The parent blocks on the child's
    /// output and exit — there is no sleep and no timeout guess anywhere.
    fn child(role: &str, dir: &Path) -> String {
        let exe = std::env::current_exe().expect("test binary path");
        // libtest names a case by its path from the crate root, so the crate
        // segment of `module_path!()` is dropped. Derived, never hardcoded, so
        // moving this module cannot silently stop re-executing the child.
        let here = module_path!();
        let path = here.split_once("::").map(|(_, rest)| rest).unwrap_or(here);
        let target = format!("{path}::child_entry");
        let mut spawned = Command::new(exe)
            .args(["--exact", "--nocapture", &target])
            .env(ROLE, role)
            .env(ROLE_DIR, dir)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("re-exec the test binary");
        let out = spawned.stdout.take().expect("piped stdout");
        let line = BufReader::new(out)
            .lines()
            .map_while(Result::ok)
            .find(|l| l.starts_with("CHILD "))
            .unwrap_or_else(|| "CHILD missing".to_string());
        spawned.wait().expect("child exits");
        line
    }

    /// The child half of every cross-process case. Inert in an ordinary run:
    /// without `ROLE` set there is nothing to play, so it is not a skipped
    /// assertion dressed up as a pass.
    #[test]
    fn child_entry() {
        let Ok(role) = std::env::var(ROLE) else {
            return;
        };
        let dir = PathBuf::from(std::env::var(ROLE_DIR).expect("child needs a directory"));
        let cancel = Cancel::new();
        let verdict = match role.as_str() {
            // Try to take the lease and say what happened.
            "acquire" => match acquire(&dir, Purpose::Write, &cancel) {
                Ok(lease) => {
                    let id = lease.id();
                    lease.release().expect("child releases");
                    format!("ACQUIRED pid={} generation={}", id.pid, id.generation)
                }
                Err(error) => format!("REFUSED {error:?}"),
            },
            // Take the lease and keep holding it until stdout is read, then
            // exit WITHOUT releasing: the OS must free it on process exit.
            "hold-then-exit" => match acquire(&dir, Purpose::Write, &cancel) {
                Ok(lease) => {
                    let id = lease.id();
                    std::mem::forget(lease);
                    format!("HELD pid={} generation={}", id.pid, id.generation)
                }
                Err(error) => format!("REFUSED {error:?}"),
            },
            other => format!("UNKNOWN role {other}"),
        };
        let mut stdout = std::io::stdout();
        writeln!(stdout, "CHILD {verdict}").expect("child reports");
        stdout.flush().expect("flush");
    }

    // ------------------------------------------------------------- G05-CH
    // Characterize what the existing arrangement does and does not give.

    #[test]
    fn ch_the_lock_file_is_inert_to_the_existing_reader() {
        // The JS reader enumerates `change-*` / `checkpoint-*` and recovery
        // sweeps `.stage-*`. The lock name must collide with none of them, or a
        // lease would corrupt the store it is meant to protect.
        assert!(!LOCK_NAME.starts_with("change-"));
        assert!(!LOCK_NAME.starts_with("checkpoint-"));
        assert!(!LOCK_NAME.starts_with(".stage-"));
        assert!(!MARKER_NAME.starts_with("change-"));
        assert!(!MARKER_NAME.starts_with("checkpoint-"));
        assert!(!MARKER_NAME.starts_with(".stage-"));
    }

    #[test]
    fn ch_a_lease_id_is_versioned_apart_from_the_store_schema() {
        let dir = coordinated("ch-id");
        let cancel = Cancel::new();
        let lease = acquire(&dir, Purpose::Write, &cancel).expect("acquire");
        let id = lease.id();
        assert_eq!(
            id.contract, LEASE_CONTRACT,
            "the handle carries its issuer contract"
        );
        assert_eq!(id.pid, std::process::id(), "the handle names its issuer");
        lease.release().expect("release");

        // A second lease of the same process is a new generation, never the
        // same handle reused after a release.
        let again = acquire(&dir, Purpose::Write, &cancel).expect("re-acquire");
        assert_ne!(
            again.id().generation,
            id.generation,
            "a released handle is not reused"
        );
        again.release().expect("release");
    }

    // -------------------------------------------------------------- G05-N
    // The ordinary owned path: acquire, work, confirm before publish, release.

    #[test]
    fn n_an_owned_store_runs_the_full_lifecycle() {
        let dir = coordinated("n-lifecycle");
        with_slot(&dir);
        let cancel = Cancel::new();

        let lease = acquire(&dir, Purpose::Write, &cancel).expect("acquire");
        lease.assert_owned().expect("owned during the work");
        let permit = lease
            .before_publish()
            .expect("ownership holds at publish time");
        permit
            .committed()
            .expect("a durable publish under a held lease succeeds");
        lease.assert_owned().expect("still owned after publishing");
        lease.release().expect("release");
    }

    #[test]
    fn n_a_write_window_and_a_backup_window_do_not_overlap() {
        let dir = coordinated("n-windows");
        let cancel = Cancel::new();

        let write = acquire(&dir, Purpose::Write, &cancel).expect("write window");
        // While the write window is open, the backup window cannot be entered.
        assert_eq!(
            child("acquire", &dir),
            "CHILD REFUSED Busy",
            "a second window must not open over an open one"
        );
        write.release().expect("close the write window");

        // Only once the first window is closed does the next one open.
        let backup = acquire(&dir, Purpose::Backup, &cancel).expect("backup window");
        backup.release().expect("close the backup window");
    }

    // -------------------------------------------------------------- G05-B
    // Two callers, one store: exactly one owns it, the other is told Busy.

    #[test]
    fn b_two_real_processes_contend_and_only_one_owns_the_store() {
        let dir = coordinated("b-contention");
        let cancel = Cancel::new();
        let held = acquire(&dir, Purpose::Write, &cancel).expect("parent acquires");

        let verdict = child("acquire", &dir);

        assert_eq!(
            verdict, "CHILD REFUSED Busy",
            "a second process must not also own the store"
        );
        held.release().expect("release");
    }

    #[test]
    fn b_the_store_is_grantable_again_once_the_holder_releases() {
        let dir = coordinated("b-handover");
        let cancel = Cancel::new();
        let held = acquire(&dir, Purpose::Write, &cancel).expect("parent acquires");
        assert_eq!(child("acquire", &dir), "CHILD REFUSED Busy");

        held.release().expect("release");

        let verdict = child("acquire", &dir);
        assert!(
            verdict.starts_with("CHILD ACQUIRED"),
            "after a release the next writer may enter: {verdict}"
        );
        // Proof that the contention above was between real separate processes
        // and not two handles inside this one.
        let reported = verdict
            .split_once("pid=")
            .and_then(|(_, rest)| rest.split_whitespace().next())
            .and_then(|pid| pid.parse::<u32>().ok())
            .expect("the child reports its own pid");
        assert_ne!(
            reported,
            std::process::id(),
            "the contending writer must be a different process"
        );
    }

    #[test]
    fn b_a_holder_that_exits_without_releasing_does_not_wedge_the_store() {
        // No timeout and no stale takeover: the OS drops the lock when the
        // holding process dies, which is exactly why no expiry is invented.
        let dir = coordinated("b-crash");
        let verdict = child("hold-then-exit", &dir);
        assert!(
            verdict.starts_with("CHILD HELD"),
            "the child must have really held it: {verdict}"
        );

        let cancel = Cancel::new();
        let lease = acquire(&dir, Purpose::Write, &cancel)
            .expect("a dead holder's lease is freed by the OS, not by an expiry we guessed");
        lease.release().expect("release");
    }

    #[test]
    fn b_the_same_process_cannot_take_the_same_store_twice() {
        let dir = coordinated("b-reentry");
        let cancel = Cancel::new();
        let first = acquire(&dir, Purpose::Write, &cancel).expect("first");

        let second = acquire(&dir, Purpose::Compact, &cancel);

        assert_eq!(
            second.unwrap_err(),
            LeaseError::Reentrant,
            "re-entry is refused, not granted"
        );
        first.release().expect("release");
        acquire(&dir, Purpose::Compact, &cancel)
            .expect("after release")
            .release()
            .expect("release");
    }

    // -------------------------------------------------------------- G05-X
    // Refused targets, and ownership lost before publication.

    #[test]
    fn x_a_symlinked_store_path_is_refused() {
        let dir = coordinated("x-link-target");
        let alias = fixture("x-link-alias")
            .parent()
            .expect("fixtures root")
            .join("x-link");
        let _ = fs::remove_file(&alias);
        symlink(&dir, &alias).expect("symlink");
        let cancel = Cancel::new();

        let refused = acquire(&alias, Purpose::Write, &cancel);

        assert!(
            matches!(refused, Err(LeaseError::InvalidTarget(_))),
            "a path alias must not reach the store behind it: {refused:?}"
        );
        assert!(
            !alias.join(LOCK_NAME).exists(),
            "a refused target is not written to"
        );
    }

    #[test]
    fn x_a_non_canonical_path_is_refused_rather_than_resolved() {
        let dir = coordinated("x-noncanonical");
        let detoured = dir.join(".").join("..").join("x-noncanonical");
        let cancel = Cancel::new();

        let refused = acquire(&detoured, Purpose::Write, &cancel);

        assert!(
            matches!(refused, Err(LeaseError::InvalidTarget(_))),
            "the lease resolves nothing for the caller (A04): {refused:?}"
        );
    }

    #[test]
    fn x_a_world_reachable_store_is_refused() {
        let dir = coordinated("x-loose");
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).expect("loosen");
        let cancel = Cancel::new();

        let refused = acquire(&dir, Purpose::Write, &cancel);

        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).expect("restore");
        assert!(
            matches!(refused, Err(LeaseError::InvalidTarget(_))),
            "an owner-only directory is a precondition: {refused:?}"
        );
    }

    #[test]
    fn x_a_missing_store_is_refused_and_no_directory_is_created() {
        let base = fixture("x-missing");
        let absent = base.join("not-a-store");
        let cancel = Cancel::new();

        let refused = acquire(&absent, Purpose::Write, &cancel);

        assert!(
            matches!(refused, Err(LeaseError::InvalidTarget(_))),
            "the lease creates no store it was asked to guard: {refused:?}"
        );
        assert!(!absent.exists(), "no arbitrary path creation");
    }

    #[test]
    fn x_a_file_where_the_store_should_be_is_refused() {
        let base = fixture("x-not-a-dir");
        let file = base.join("plain");
        fs::write(&file, b"not a store").expect("file");
        let cancel = Cancel::new();

        assert!(matches!(
            acquire(&file, Purpose::Write, &cancel),
            Err(LeaseError::InvalidTarget(_))
        ));
    }

    #[test]
    fn x_publishing_after_the_directory_was_swapped_is_an_ownership_loss() {
        // The classic alias attack: the lease validated one directory, then the
        // name was pointed at a different one before the publish.
        let dir = coordinated("x-swap");
        let cancel = Cancel::new();
        let lease = acquire(&dir, Purpose::Write, &cancel).expect("acquire");
        lease.assert_owned().expect("owned at first");

        let moved = dir.parent().expect("parent").join("x-swap-moved");
        let _ = fs::remove_dir_all(&moved);
        fs::rename(&dir, &moved).expect("move the validated directory away");
        let replacement = coordinated("x-swap");

        let refused = lease.before_publish();

        assert!(
            matches!(refused, Err(LeaseError::OwnershipLost(_))),
            "a publish must not land in a directory that is no longer the one we locked: {refused:?}"
        );
        assert!(
            matches!(lease.assert_owned(), Err(LeaseError::OwnershipLost(_))),
            "ownership loss is reported for every later check too"
        );
        assert!(
            !replacement.join("change-1").exists(),
            "nothing was committed to the replacement"
        );
    }

    #[test]
    fn x_an_uncoordinated_store_refuses_recovery_and_migration() {
        // Mixed execution with a writer that never takes the lease cannot be
        // excluded, so the operations that depend on exclusion are refused
        // outright rather than performed on a hope.
        let dir = fixture("x-uncoordinated"); // deliberately no marker
        with_slot(&dir);
        let cancel = Cancel::new();

        for purpose in [Purpose::Recover, Purpose::Migrate] {
            assert_eq!(
                acquire(&dir, purpose, &cancel).err(),
                Some(LeaseError::MixedWritersUnsupported),
                "{purpose:?} must not run where uncoordinated writers are possible"
            );
        }
        // An ordinary write is still allowed: it does not claim exclusion over
        // a writer that bypasses the lease, and says so in Writer.md.
        acquire(&dir, Purpose::Write, &cancel)
            .expect("plain write")
            .release()
            .expect("release");
    }

    #[test]
    fn x_an_uncertain_publish_is_neither_success_nor_failure() {
        let dir = coordinated("x-uncertain");
        let cancel = Cancel::new();
        let lease = acquire(&dir, Purpose::Write, &cancel).expect("acquire");

        let permit = lease.before_publish().expect("ownership holds");
        let outcome = permit.uncertain();

        assert_eq!(outcome, LeaseError::CommitUncertain);
        assert_ne!(outcome, LeaseError::OwnershipLost("swapped"), "not a loss");
        assert_ne!(outcome, LeaseError::Busy, "not a contention result");
        lease.release().expect("release");
    }

    #[test]
    fn x_a_loss_discovered_after_publishing_is_uncertain_not_a_failure() {
        // M2 B2. `committed()` asks after the write has gone out, so a loss
        // seen from there cannot be a plain failure — the publish may have
        // landed. The pre-publish case above keeps the other answer.
        let dir = coordinated("x-post-publish-loss");
        let cancel = Cancel::new();
        let lease = acquire(&dir, Purpose::Write, &cancel).expect("acquire");
        let permit = lease
            .before_publish()
            .expect("ownership holds at publish time");

        // Only now, after the permit was issued, does the store go.
        fs::remove_file(dir.join(LOCK_NAME)).expect("removing our own marker");

        assert_eq!(
            permit.committed(),
            Err(LeaseError::CommitUncertain),
            "a post-publication loss is G06's question, not a verdict"
        );
        // The loss itself is still recorded on the lease, stickily.
        assert!(matches!(
            lease.assert_owned(),
            Err(LeaseError::OwnershipLost(_))
        ));
    }

    // -------------------------------------------------------------- G05-R
    // Cancellation: a cancelled wait never proceeds into execution.

    #[test]
    fn r_a_cancelled_request_never_acquires() {
        let dir = coordinated("r-precancel");
        let cancel = Cancel::new();
        cancel.cancel();

        let refused = acquire(&dir, Purpose::Write, &cancel);

        assert_eq!(refused.err(), Some(LeaseError::Canceled));
        assert!(
            !dir.join(LOCK_NAME).exists(),
            "a cancelled request touches nothing in the store"
        );
    }

    #[test]
    fn r_cancelling_while_another_holds_does_not_lead_to_execution() {
        let dir = coordinated("r-cancel-wait");
        let holder_cancel = Cancel::new();
        let held = acquire(&dir, Purpose::Write, &holder_cancel).expect("holder");

        // The waiter is cancelled; it must come back cancelled, not busy and
        // certainly not holding the lease.
        let waiter_cancel = Cancel::new();
        waiter_cancel.cancel();
        let refused = acquire(&dir, Purpose::Write, &waiter_cancel);
        assert_eq!(refused.err(), Some(LeaseError::Canceled));

        // The holder is unaffected and still owns it.
        held.assert_owned().expect("the holder keeps its lease");
        held.release().expect("release");
    }

    #[test]
    fn r_a_fresh_request_after_a_cancellation_enters_on_a_new_generation() {
        let dir = coordinated("r-retry");
        let canceled = Cancel::new();
        canceled.cancel();
        assert_eq!(
            acquire(&dir, Purpose::Write, &canceled).err(),
            Some(LeaseError::Canceled)
        );

        let live = Cancel::new();
        let lease = acquire(&dir, Purpose::Write, &live).expect("a new request may enter");
        assert_eq!(lease.id().contract, LEASE_CONTRACT);
        assert!(!lease.is_released());
        lease.release().expect("release");
    }

    #[test]
    fn r_a_released_lease_cannot_be_used_to_publish() {
        let dir = coordinated("r-after-release");
        let cancel = Cancel::new();
        let lease = acquire(&dir, Purpose::Write, &cancel).expect("acquire");
        let generation = lease.id().generation;
        lease.release().expect("release");

        // A new lease is a new generation; the old token is gone, not revived.
        let next = acquire(&dir, Purpose::Write, &cancel).expect("next");
        assert_ne!(
            next.id().generation,
            generation,
            "a past token is never reused"
        );
        next.release().expect("release");
    }

    #[test]
    fn x_the_store_root_keeps_its_identity_across_the_lease() {
        let dir = coordinated("x-identity");
        let before = fs::symlink_metadata(&dir).expect("stat");
        let cancel = Cancel::new();

        let lease = acquire(&dir, Purpose::Write, &cancel).expect("acquire");
        lease
            .before_publish()
            .expect("permit")
            .committed()
            .expect("commit");
        lease.release().expect("release");

        let after = fs::symlink_metadata(&dir).expect("stat");
        assert_eq!((before.dev(), before.ino()), (after.dev(), after.ino()));
        assert_eq!(
            after.permissions().mode() & 0o777,
            0o700,
            "the lease does not relax the store"
        );
    }
}
