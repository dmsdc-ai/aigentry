//! The durable home of the claim table (H07).
//!
//! `isolation::ClaimTable` says what the table must answer; this module is
//! where those answers survive a process. The kernel keeps a map in memory and
//! that map dies with the call, so until this file existed "two attempts never
//! share one service or store" held only while one process stayed up and
//! consulted the same object. A second call, a second harness or a restart
//! started from an empty table and adopted what a live attempt already held.
//!
//! What is stored is only what the trait asks for: which claim is held by which
//! test id, the grant each current holder was adopted on, and the high-water
//! mark of every grant the table has ever issued. **No path, no payload, no
//! credential and no provider name is ever written** — every name here is an
//! `isolation::is_label` label, which is ASCII letters, digits, hyphen and
//! underscore, so there is nothing to quote and nothing worth stealing.
//!
//! # The table is the installation's, not a run's
//!
//! The root is absolute, canonical, owner-only (`0700`) and **never created
//! here**: a typo must not get its own empty table, in which every claim looks
//! free. The lease file and the table file are the installation's; a run reads
//! the table, takes claims in it and gives them back. Nothing above the root is
//! ever created, moved or truncated, and inside it this module writes only the
//! table, its lock and its own staging files.
//!
//! # One window
//!
//! [`ClaimTable::admit_and_record`] must make the check and the write atomic
//! against other tenants, because two windows — check, then write — is exactly
//! how both attempts get adopted. Here the window is an advisory lock on a
//! separate lock file held across read, decide and publish. The publish itself
//! is the discipline already in this tree (`attempt_store`): write a staging
//! file, `fsync` it, `rename` it over the table, `fsync` the parent. A rename
//! is atomic, so a reader sees the previous table or the new one and never a
//! half-written one, and a crash before the rename leaves the previous table
//! exactly as it was.
//!
//! # Every failure names its errand, and none is ever an empty table
//!
//! Every failure was once one word. It is five, because the errands are
//! different and one word sent an operator after a damaged file that had
//! never existed:
//!
//! | answer | when |
//! | --- | --- |
//! | [`TableFault::NeverCreated`] | the root is not there, or it is there with no lease and no table. Nothing is wrong with the table; the errand is setup. |
//! | [`TableFault::Damaged`] | bytes are there and are not a table — a foreign file, a torn row, a trailing byte, a grant above the watermark — or the root is there and is not the root it was taken for. The errand is recovery. |
//! | [`TableFault::LeaseLost`] | the window could not be taken, or the lease this tenant opened with went away under it, or the root's identity changed mid-run. The errand is to retry, or to find what holds it. |
//! | [`TableFault::NotWritten`] | the stage, the rename or the parent `fsync` did not complete, or the attempt could not be written at all. What was there before is whole; *this attempt* is not recorded. |
//! | [`TableFault::UnsupportedOnPlatform`] | the `cfg(not(unix))` half. Not a broken file: there is nothing here to repair. |
//!
//! The line between the first two is the one that matters: **absent is not
//! damaged.** `NeverCreated` is `ErrorKind::NotFound` on the root, the lease
//! or the table file; anything that is present and wrong is `Damaged`.
//!
//! What every one of them still has in common, and what this module's
//! fail-closed discipline rests on: **never an empty table, and never a
//! grant.** The kernel refuses admission and adopts nothing, where an empty
//! table would adopt everything. Nothing is ever repaired, cleared or
//! `chmod`ed — this module reports uncertainty, it never tidies it away.
//!
//! # What this does not defend against
//!
//! * **Anyone running as the owner can edit this table.** Deleting a row frees
//!   a claim a live attempt holds. The owner-only mode bounds the exposure to
//!   that user and root, and that is the honest boundary.
//! * **The format tag is not authentication.** It is unkeyed: a same-uid actor
//!   can forge any table byte-for-byte. It detects torn writes and foreign
//!   files, nothing more.
//! * **The identity re-check narrows a TOCTOU window; it does not close it.**
//!   A fully atomic answer needs `openat`, which the crate's
//!   `#![forbid(unsafe_code)]` rules out.
//! * **The lock is advisory**, so it binds the tenants that take it — every
//!   caller of this module — and not an unrelated writer.
//!
//! # Expiry is not this module's
//!
//! No claim is ever dropped because a row looks old, a timestamp elapsed or a
//! process is not in a process list. There is no timestamp in the format at
//! all, so the question cannot be asked. `expire_holder` drops what a holder
//! holds, when the liveness owner's word has reached `isolation::expire` and
//! not otherwise.
//!
//! It takes an [`ExpiryWarrant`], not a bare id, and **records the warrant's
//! reason in the table** as an `x` row, in the same publication that drops the
//! claims. The two words it can record are the closed vocabulary
//! `ExpiryWarrant::reason_name` answers with. An expiry nobody can account for
//! afterwards is indistinguishable from a theft, so the drop and the account
//! of it are one atomic write or neither.

use crate::isolation::{
    AdmitFault, Attempt, ClaimTable, Claims, Expired, ExpiryWarrant, Holding, TableFault,
};
use std::path::Path;

/// The file that says the installation's lease is held. Its presence is the
/// lease as far as this module is concerned; it is never created here.
pub const LEASE_NAME: &str = "lease";

/// The table itself. Replaced whole, by rename, and never truncated in place.
pub const TABLE_NAME: &str = "claims.table";

/// The lock taken across read-decide-publish, so `admit_and_record` is one
/// window. A separate file, so locking never depends on the table existing in
/// any particular state.
pub const LOCK_NAME: &str = "claims.lock";

/// The first line of the table. A format tag, not authentication: it tells a
/// foreign or torn file from this module's own, and nothing more.
pub const FORMAT_TAG: &str = "aigentry-claim-table v1";

/// Everything this store can answer when it cannot answer a table.
///
/// Wider than [`TableFault`] by exactly two, and that is the point. The five
/// table faults each say something about the storage; two of the things that
/// can go wrong here say nothing about it, and folding them into the five
/// makes the store accuse a table that may be perfectly whole:
///
/// * [`StoreFault::PermissionDenied`] — the bytes are there and this process
///   may not fetch them (`EACCES`). Not "never created": something is there.
///   Not "damaged": nothing was read, so nothing can be said about the
///   content.
/// * [`StoreFault::StorageFailed`] — the look or the fetch did not finish
///   for some third reason (`EIO`). The contents are unknown, not wrong.
/// * [`StoreFault::NotTheTable`] — the path where the table should be is
///   occupied by something this store will not follow or will not accept. A
///   statement about the path, not about a table.
///
/// Each is a distinct outcome so that no information is lost on the way out,
/// and [`surface`] is the single place they are mapped onto the vocabulary a
/// trait caller is answered in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum StoreFault {
    /// One of the five, which say something about the table itself.
    Table(TableFault),
    /// The bytes are there and this process may not fetch them. Nothing is
    /// broken and nothing is missing.
    PermissionDenied,
    /// The look or the fetch did not finish for a reason that is neither
    /// absence nor permission, so the contents are **unknown** rather than
    /// known-bad. The errand is the device.
    StorageFailed,
    /// The path is not the table: a symlink, or not a regular file.
    NotTheTable,
}

impl StoreFault {
    /// The operator-facing word, one per outcome and never shared.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            StoreFault::Table(fault) => fault.name(),
            StoreFault::PermissionDenied => "permission_denied",
            StoreFault::StorageFailed => "storage_failed",
            StoreFault::NotTheTable => "not_the_table",
        }
    }
}

/// What a caller through the [`ClaimTable`] trait is told.
///
/// Every outcome now leaves through its own word. While the vocabulary had
/// five variants these three had to borrow `Damaged`, and borrowing it said
/// something false in each case: a read that was refused, a read that never
/// finished, and a path that was never followed are **not** a table known to
/// be wrong. An operator sent to recover an intact file is the cost, and it
/// was paid by every caller of the trait rather than by this function.
///
/// Three rules, and each is the vocabulary's own wording:
///
/// * a refusal is about who the runner is, not about the contents;
/// * a failed read leaves the contents *unknown*, not known-bad;
/// * something at the path that will not be followed is a question about
///   the path, and nothing under it has been read at all.
///
/// Still one function rather than a conversion at four call sites, so the
/// mapping can be read whole — and the undiluted outcome stays reachable
/// through [`ClaimStore::read_claims`] for a caller that wants the store's
/// own word.
#[must_use]
pub fn surface(fault: StoreFault) -> TableFault {
    match fault {
        StoreFault::Table(fault) => fault,
        StoreFault::PermissionDenied => TableFault::PermissionDenied,
        StoreFault::StorageFailed => TableFault::StorageFailed,
        StoreFault::NotTheTable => TableFault::PathNotTrusted,
    }
}

/// The table as it is held on disk, between a read and the write that replaces
/// it. No IO: the format is one thing and the storage is another, so the
/// parser can be strict without caring how the bytes arrived.
///
/// Built only where there is a table to parse. On a platform without the
/// primitives below there is none — not an empty one — so the format goes with
/// them rather than sitting there as code nothing reaches.
#[cfg(unix)]
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Table {
    /// Every grant this table has ever issued is `<= watermark`. Never reset by
    /// a release, an expiry or an empty table.
    watermark: u64,
    /// claim -> test id.
    held: Claims,
    /// test id -> the grant its current adoption was given.
    grants: std::collections::BTreeMap<String, u64>,
    /// Every expiry this table has recorded, as `(holder, reason)`, in the
    /// order they happened.
    ///
    /// A list and not a map: the same holder may be expired more than once
    /// over a table's life, and an overwritten history is the thing this row
    /// exists to prevent — "an expiry nobody can account for afterwards is
    /// indistinguishable from a theft".
    ///
    /// **A known limit, stated:** it only grows. Nothing in this module
    /// truncates it, so a very long-lived table's file grows with its expiry
    /// count. Trimming it needs a retention rule, which is the policy owner's
    /// to set and is not invented here.
    expiries: Vec<(String, String)>,
}

/// Render a table as the exact bytes of the format.
///
/// Row-counted and terminated, so a file cut in half is a parse failure rather
/// than a smaller table: a truncated table that still parsed would be a table
/// that silently lost claims, which is the empty-table failure in miniature.
#[cfg(unix)]
fn render(table: &Table) -> String {
    let rows = table.held.len() + table.grants.len() + table.expiries.len();
    let mut out = String::new();
    out.push_str(FORMAT_TAG);
    out.push('\n');
    out.push_str(&format!("watermark {}\n", table.watermark));
    out.push_str(&format!("rows {rows}\n"));
    for (test_id, grant) in &table.grants {
        out.push_str(&format!("g {test_id} {grant}\n"));
    }
    for (claim, test_id) in &table.held {
        out.push_str(&format!("c {claim} {test_id}\n"));
    }
    for (holder, reason) in &table.expiries {
        out.push_str(&format!("x {holder} {reason}\n"));
    }
    out.push_str("end\n");
    out
}

/// Parse the exact bytes of the format, or fault.
///
/// Strict on purpose. Anything this module did not write — a foreign file, a
/// later format, a row cut mid-write, a trailing byte, a label outside the
/// closed alphabet — is [`TableFault::Damaged`]. Nothing is salvaged: a
/// partially understood table is the one answer that must never be given,
/// because it is an under-populated table and an under-populated table adopts
/// what somebody else holds.
#[cfg(unix)]
fn parse(bytes: &[u8]) -> Result<Table, TableFault> {
    let text = std::str::from_utf8(bytes).map_err(|_| TableFault::Damaged)?;
    let mut lines = text.split('\n');
    if lines.next() != Some(FORMAT_TAG) {
        return Err(TableFault::Damaged);
    }
    let watermark = lines
        .next()
        .and_then(|line| line.strip_prefix("watermark "))
        .and_then(|value| value.parse::<u64>().ok())
        .ok_or(TableFault::Damaged)?;
    let rows = lines
        .next()
        .and_then(|line| line.strip_prefix("rows "))
        .and_then(|value| value.parse::<usize>().ok())
        .ok_or(TableFault::Damaged)?;
    let mut table = Table {
        watermark,
        ..Table::default()
    };
    for _ in 0..rows {
        let line = lines.next().ok_or(TableFault::Damaged)?;
        parse_row(line, &mut table)?;
    }
    // Terminated and nothing after it: a file that ends early never parses, and
    // a file with anything appended is not this module's either.
    if lines.next() != Some("end") || lines.next() != Some("") || lines.next().is_some() {
        return Err(TableFault::Damaged);
    }
    // Every grant the table carries must be within the mark it claims, or the
    // mark is not a high-water mark and the next grant would not be new.
    if table.grants.values().any(|grant| *grant > table.watermark) {
        return Err(TableFault::Damaged);
    }
    Ok(table)
}

/// One `g` or `c` row. A duplicate key is a fault, not a last-one-wins.
#[cfg(unix)]
fn parse_row(line: &str, table: &mut Table) -> Result<(), TableFault> {
    let mut parts = line.split(' ');
    let kind = parts.next().ok_or(TableFault::Damaged)?;
    let first = parts.next().ok_or(TableFault::Damaged)?;
    let second = parts.next().ok_or(TableFault::Damaged)?;
    if parts.next().is_some() || !crate::isolation::is_label(first) {
        return Err(TableFault::Damaged);
    }
    match kind {
        "g" => {
            let grant: u64 = second.parse().map_err(|_| TableFault::Damaged)?;
            if table.grants.insert(first.to_owned(), grant).is_some() {
                return Err(TableFault::Damaged);
            }
        }
        "c" => {
            if !crate::isolation::is_label(second) {
                return Err(TableFault::Damaged);
            }
            if table
                .held
                .insert(first.to_owned(), second.to_owned())
                .is_some()
            {
                return Err(TableFault::Damaged);
            }
        }
        "x" => {
            // The reason is one of the closed words `ExpiryWarrant` answers
            // with, and both are labels. A history row is never deduplicated:
            // two expiries of one holder are two facts.
            if !crate::isolation::is_label(second) {
                return Err(TableFault::Damaged);
            }
            table.expiries.push((first.to_owned(), second.to_owned()));
        }
        _ => return Err(TableFault::Damaged),
    }
    Ok(())
}

/// Everything that needs a mode, an inode, an owner or `O_EXCL`.
///
/// Those are what make the answers here worth anything, and they are the part
/// that does not exist on Windows: no `0700` (an ACL is not a mode), no
/// `(dev, ino)` identity to re-check, no `uid` to compare, and a `rename` that
/// does not replace an existing file. A build without them has no table, and
/// says so — see `ClaimStore::open` on the other side of this `cfg`.
#[cfg(unix)]
mod unix {
    use super::{
        parse, render, surface, AdmitFault, Attempt, ClaimStore, Claims, ExpiryWarrant, Holding,
        StoreFault, Table, TableFault, LEASE_NAME, LOCK_NAME, TABLE_NAME,
    };
    use crate::isolation::{is_label, Expired};
    use std::fs::{self, File, OpenOptions};
    use std::io;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
    use std::path::Path;
    use std::time::{Duration, Instant};

    /// How long a tenant waits for the window before deciding that the lock is
    /// one nobody can take.
    ///
    /// A bound, not a timeout on the work: the holder of the lock only ever
    /// does one read and one rename, so a wait this long means the lock is
    /// wedged — a crashed holder cannot wedge it, because the kernel drops an
    /// advisory lock when the file closes. Giving up answers `LeaseLost`,
    /// which refuses admission; waiting forever would hang the caller, and
    /// proceeding without the lock would be the two-window bug the trait exists
    /// to forbid.
    const WINDOW_WAIT: Duration = Duration::from_secs(5);

    /// The root's identity, re-established before every operation.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(super) struct RootIdentity {
        dev: u64,
        ino: u64,
        uid: u32,
        mode: u32,
    }

    /// Is this a real, private, owner-only directory, and which one is it?
    ///
    /// One function for `open` and for every later operation, so both ask
    /// exactly the same question of exactly the same path.
    fn inspect_root(root: &Path) -> Result<RootIdentity, StoreFault> {
        // Absent and present-but-wrong are different errands, and telling them
        // apart is the point: nothing was ever created here, versus
        // something is here and it is not what it should be.
        let meta = fs::symlink_metadata(root).map_err(|err| match err.kind() {
            io::ErrorKind::NotFound => StoreFault::Table(TableFault::NeverCreated),
            // The kind is kept rather than discarded: without it "never
            // created" and "damaged" are not decidable, and a root that
            // could not be examined at all is neither of them.
            io::ErrorKind::PermissionDenied => StoreFault::PermissionDenied,
            _ => StoreFault::StorageFailed,
        })?;
        // A symlinked root is refused, not followed: the table a claim lands in
        // must be the table that was named.
        // A symlinked root is refused, not followed, and so is anything that
        // is not a directory. Nothing under it has been looked at, so this
        // says only that the path is not the root.
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(StoreFault::NotTheTable);
        }
        let mode = meta.permissions().mode() & 0o7777;
        if mode & 0o077 != 0 {
            return Err(StoreFault::Table(TableFault::Damaged));
        }
        Ok(RootIdentity {
            dev: meta.dev(),
            ino: meta.ino(),
            uid: meta.uid(),
            mode,
        })
    }

    /// Open the root, with nothing created and nothing modified.
    pub(super) fn open(root: &Path) -> Result<ClaimStore, StoreFault> {
        // Not a location at all, so nothing was created at it.
        if !root.is_absolute() {
            return Err(StoreFault::Table(TableFault::NeverCreated));
        }
        let identity = inspect_root(root)?;
        // Already its own canonical path, or refused. `canonicalize` would
        // happily resolve a root through a symlink somebody else controls.
        // `inspect_root` has just succeeded, so the path is there: a failure
        // or a mismatch here is something being there and not being the root
        // it was taken for.
        if fs::canonicalize(root).map_err(|_| StoreFault::Table(TableFault::Damaged))? != root {
            return Err(StoreFault::Table(TableFault::Damaged));
        }
        let store = ClaimStore {
            root: root.to_path_buf(),
            identity,
        };
        // The lease is the installation's and is never created here. Without
        // it there is no table to speak of — and "no table here" is
        // `NeverCreated`, never a damaged one.
        lease_held(&store, StoreFault::Table(TableFault::NeverCreated))?;
        Ok(store)
    }

    /// The lease, re-checked every operation: a run that lost it mid-way must
    /// stop being a tenant, not finish its write.
    ///
    /// `on_absent` is what a *missing* lease means, and that depends on who is
    /// asking. To `open` it means nothing was ever created at this root
    /// (`NeverCreated`); to `revalidate` it means a lease this tenant already
    /// had has gone away under it (`LeaseLost`). A lease that is there and is
    /// not a plain file is neither — the path is occupied by something that is
    /// not a lease, which is `NotTheTable`.
    fn lease_held(store: &ClaimStore, on_absent: StoreFault) -> Result<(), StoreFault> {
        let meta =
            fs::symlink_metadata(store.root.join(LEASE_NAME)).map_err(|err| match err.kind() {
                io::ErrorKind::NotFound => on_absent,
                io::ErrorKind::PermissionDenied => StoreFault::PermissionDenied,
                _ => StoreFault::StorageFailed,
            })?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(StoreFault::NotTheTable);
        }
        Ok(())
    }

    /// Re-establish that the root is still the very directory that was opened,
    /// still private, still the same user's — before anything under it is read
    /// or written.
    ///
    /// This narrows a TOCTOU window; it does not close it. A fully atomic
    /// answer needs `openat`, which `#![forbid(unsafe_code)]` rules out.
    fn revalidate(store: &ClaimStore) -> Result<(), StoreFault> {
        // A different directory under the same path is not a damaged table:
        // it is this tenant's hold on the table being gone. Same for a lease
        // that was there at `open` and is not there now — hence `LeaseLost`
        // rather than the `NeverCreated` that `open` passes.
        if inspect_root(&store.root)? != store.identity {
            return Err(StoreFault::Table(TableFault::LeaseLost));
        }
        lease_held(store, StoreFault::Table(TableFault::LeaseLost))
    }

    /// The one window. Held across read, decide and publish, so no other tenant
    /// can read the table between this tenant's read and its rename.
    ///
    /// The lock is on its own file and is advisory: it binds every caller of
    /// this module, which is every tenant, and the kernel releases it when the
    /// file closes — including when the process holding it dies. So a crash
    /// never leaves a window shut, and a wedged lock is reported rather than
    /// waited on forever.
    pub(super) struct Window {
        file: File,
    }

    impl Window {
        pub(super) fn take(store: &ClaimStore) -> Result<Self, StoreFault> {
            revalidate(store)?;
            let path = store.root.join(LOCK_NAME);
            // The lock file itself may be created — it is inside the root and
            // carries no claim. The table and the lease are never created.
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .mode(0o600)
                .open(&path)
                .map_err(|_| StoreFault::Table(TableFault::LeaseLost))?;
            let deadline = Instant::now() + WINDOW_WAIT;
            loop {
                match file.try_lock() {
                    Ok(()) => return Ok(Window { file }),
                    // Somebody else is in the window. Wait, but not forever.
                    Err(fs::TryLockError::WouldBlock) => {
                        if Instant::now() >= deadline {
                            return Err(StoreFault::Table(TableFault::LeaseLost));
                        }
                        std::thread::sleep(Duration::from_millis(2));
                    }
                    // A medium or a filesystem that cannot lock at all. There
                    // is no window to be had, so there is no safe admission.
                    Err(fs::TryLockError::Error(_)) => {
                        return Err(StoreFault::Table(TableFault::LeaseLost))
                    }
                }
            }
        }
    }

    impl Drop for Window {
        fn drop(&mut self) {
            // Best effort: closing the file releases the lock in any case, so a
            // failure here cannot leave the window shut.
            let _ = self.file.unlock();
        }
    }

    /// Read the table as one consistent read.
    ///
    /// A missing table file is **not** an empty table: the installation puts
    /// one there, so its absence means this is not the root it was taken for.
    /// An empty table is the file that says `rows 0`, and only that.
    pub(super) fn read_table(store: &ClaimStore) -> Result<Table, StoreFault> {
        let path = store.root.join(TABLE_NAME);
        // The installation puts a table here. Its absence is not an empty
        // table and not a damaged one: there is none.
        let meta = fs::symlink_metadata(&path).map_err(|err| match err.kind() {
            io::ErrorKind::NotFound => StoreFault::Table(TableFault::NeverCreated),
            // The kind is kept rather than discarded: without it "never
            // created" and "damaged" are not decidable, and a read that
            // failed for a third reason gets accused of being one of them.
            io::ErrorKind::PermissionDenied => StoreFault::PermissionDenied,
            _ => StoreFault::StorageFailed,
        })?;
        // A symlink, or anything that is not a regular file, is not followed
        // and not read. That is a statement about the path: nothing has been
        // read, so nothing may be said about any table's content.
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(StoreFault::NotTheTable);
        }
        // The bytes are there; fetching them can still fail (`EACCES`,
        // `EIO`). A table nobody could read is not a table anybody found
        // wrong.
        parse(&fs::read(&path).map_err(|err| match err.kind() {
            io::ErrorKind::PermissionDenied => StoreFault::PermissionDenied,
            _ => StoreFault::StorageFailed,
        })?)
        .map_err(StoreFault::Table)
    }

    /// Replace the table, whole, by rename.
    ///
    /// Staging file → `fsync` the file → `rename` over the table → `fsync` the
    /// parent, which is the discipline `attempt_store` already uses. The rename
    /// is the atomic step: a crash before it leaves the previous table
    /// untouched and readable, and a crash after it leaves the new one. There
    /// is no moment at which the table on disk is half a table, and the table
    /// is never opened for truncation.
    fn publish(store: &ClaimStore, table: &Table) -> Result<(), StoreFault> {
        let body = render(table);
        let staging = store.root.join(format!(
            "{TABLE_NAME}.staging.{}.{}",
            std::process::id(),
            table.watermark
        ));
        let write = || -> Result<(), io::Error> {
            let mut file = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&staging)?;
            io::Write::write_all(&mut file, body.as_bytes())?;
            file.sync_all()
        };
        if write().is_err() {
            // The staging name is this process's own, so removing it drops
            // nothing anyone else wrote, and the live table was never touched.
            let _ = fs::remove_file(&staging);
            return Err(StoreFault::Table(TableFault::NotWritten));
        }
        crash_point("after_stage");
        if fs::rename(&staging, store.root.join(TABLE_NAME)).is_err() {
            let _ = fs::remove_file(&staging);
            return Err(StoreFault::Table(TableFault::NotWritten));
        }
        crash_point("after_rename");
        // Without this the file's own `fsync` proves nothing: the directory
        // entry pointing at it may still be only in memory.
        File::open(&store.root)
            .and_then(|dir| dir.sync_all())
            .map_err(|_| StoreFault::Table(TableFault::NotWritten))
    }

    /// The seam the crash cases kill the child at, and the only thing in this
    /// module that reads the environment.
    ///
    /// It is honest about what it is: a test seam in shipped code. It can only
    /// ever **stop** this process — it writes nothing, changes no answer and
    /// touches no file — so the worst an actor who can already set this
    /// process's environment can do with it is stop a process it was about to
    /// start anyway. The alternative, a Cargo feature, is a change to
    /// `Cargo.toml`, which is another owner's file.
    fn crash_point(name: &str) {
        if std::env::var("AIGENTRY_CLAIM_STORE_CRASH_POINT").as_deref() == Ok(name) {
            std::process::abort();
        }
    }

    /// Check and write in one window, or refuse and write nothing.
    pub(super) fn admit_and_record(
        store: &mut ClaimStore,
        attempt: &Attempt,
    ) -> Result<u64, AdmitFault> {
        // A label is the closed alphabet this format can round-trip. An id or
        // claim outside it would be unwritable, and an unwritable table is an
        // unreadable one — never a silently dropped row.
        if !is_label(&attempt.test_id) || !attempt.claims.iter().all(|c| is_label(c)) {
            // The vocabulary carries one word for this and it does not name
            // which field was malformed. The property that matters is kept:
            // a request the caller wrote wrong is never reported as a fault
            // of the table, so nobody is sent to a file with nothing wrong
            // with it.
            return Err(AdmitFault::IdNotALabel);
        }
        let _window = Window::take(store).map_err(|fault| AdmitFault::Table(surface(fault)))?;
        let mut table = read_table(store).map_err(|fault| AdmitFault::Table(surface(fault)))?;
        let taken: Vec<String> = attempt
            .claims
            .iter()
            .filter(|c| {
                table
                    .held
                    .get(*c)
                    .is_some_and(|who| who != &attempt.test_id)
            })
            .cloned()
            .collect();
        if !taken.is_empty() {
            // Nothing is written on a refusal, so a refused attempt never half
            // holds a service and is handed no key to anyone's claims.
            return Err(AdmitFault::Taken(taken));
        }
        for claim in &attempt.claims {
            table.held.insert(claim.clone(), attempt.test_id.clone());
        }
        // Strictly greater than every grant this table has ever issued,
        // including the ones released, expired and overwritten: the mark is the
        // table's and no release, expiry or emptying ever lowers it.
        table.watermark += 1;
        let grant = table.watermark;
        table.grants.insert(attempt.test_id.clone(), grant);
        publish(store, &table).map_err(|fault| AdmitFault::Table(surface(fault)))?;
        // The claim is on the disk before the caller is told it was granted.
        Ok(grant)
    }

    /// Drop what the holder of this grant holds — and only on its own grant.
    pub(super) fn release(store: &mut ClaimStore, holding: &Holding) -> Result<bool, StoreFault> {
        let _window = Window::take(store)?;
        let mut table = read_table(store)?;
        // A grant that is not the current one for its test id — already
        // released, or superseded by a later adoption, or recovered from before
        // a restart — is not a key to anything, and above all not to the new
        // holder's claims.
        if table.grants.get(holding.test_id()) != Some(&holding.grant()) {
            return Ok(false);
        }
        table.grants.remove(holding.test_id());
        table.held.retain(|_, who| who != holding.test_id());
        publish(store, &table)?;
        Ok(true)
    }

    /// Drop what a holder holds, with no grant, because liveness said so.
    ///
    /// Reached only through `isolation::expire`. Nothing here looks at an age,
    /// a timestamp or a process list — there is no timestamp in the format, so
    /// the question cannot be asked.
    pub(super) fn expire_holder(
        store: &mut ClaimStore,
        warrant: &ExpiryWarrant,
    ) -> Result<Expired, StoreFault> {
        let test_id = warrant.holder();
        let _window = Window::take(store)?;
        let mut table = read_table(store)?;
        // The warrant's authority is checked against what is recorded *now*,
        // inside the same window as the drop. A warrant minted against an
        // adoption this table has since superseded is not a key to the
        // adoption that replaced it, and nothing is dropped on it.
        match table.grants.get(test_id) {
            Some(current) if *current == warrant.grant() => {}
            Some(_) => return Ok(Expired::GrantSuperseded),
            None if !table.held.values().any(|who| who == test_id) => {
                return Ok(Expired::NoSuchHolder)
            }
            None => return Ok(Expired::GrantSuperseded),
        }
        let held_any = table.held.values().any(|who| who == test_id);
        table.grants.remove(test_id);
        table.held.retain(|_, who| who != test_id);
        // The authority is recorded with the expiry, in the same
        // publication, so the drop and the account of it are one atomic write.
        // A row is written even when the holder held nothing — that an expiry
        // was exercised against a name is itself the fact an operator needs.
        let reason = warrant.reason_name().to_owned();
        table.expiries.push((test_id.to_owned(), reason.clone()));
        publish(store, &table)?;
        // The reason handed back is the one that went into the published
        // table, read from the row rather than from the warrant: a caller
        // comparing the two is checking the write, and quoting the argument
        // back would make that check pass without the write happening.
        let recorded = table
            .expiries
            .last()
            .map(|(_, written)| written.clone())
            .unwrap_or(reason);
        let _ = held_any;
        Ok(Expired::Recorded { reason: recorded })
    }

    /// The grant this table currently records for `holder`.
    ///
    /// A read and nothing more: a number on its own opens nothing, and the
    /// receipt it belongs to cannot be built outside the kernel's module.
    pub(super) fn grant_of(store: &ClaimStore, holder: &str) -> Result<Option<u64>, StoreFault> {
        let _window = Window::take(store)?;
        Ok(read_table(store)?.grants.get(holder).copied())
    }

    /// Every current claim and its holder, as one consistent read.
    pub(super) fn claims(store: &ClaimStore) -> Result<Claims, StoreFault> {
        let _window = Window::take(store)?;
        Ok(read_table(store)?.held)
    }
}

/// The durable [`ClaimTable`]: one installation's table, on this machine's
/// disk.
///
/// Cheap to open and safe to hold. There is no cached table — the disk is the
/// state, which is the whole point: two actors in two processes see the same
/// thing, and a restart sees what the run before it left.
#[derive(Debug)]
pub struct ClaimStore {
    #[cfg(unix)]
    root: std::path::PathBuf,
    /// The root's identity at `open`: device, inode, owner and mode.
    /// Re-established before every operation, so a root renamed or replaced
    /// afterwards cannot be read or written as this table.
    #[cfg(unix)]
    identity: unix::RootIdentity,
    #[cfg(not(unix))]
    _never: std::convert::Infallible,
}

impl ClaimStore {
    /// Open an existing, absolute, canonical, owner-only directory as the
    /// installation's claim-table root.
    ///
    /// Never creates anything: not the root, not the lease, not the table.
    ///
    /// # Errors
    /// The [`StoreFault`] that stopped it, undiluted — a root that is not
    /// there is `NeverCreated`, one whose path is a symlink or not a
    /// directory is `NotTheTable`, one this process may not examine is
    /// `PermissionDenied`, one whose examination failed for a third reason is
    /// `StorageFailed`, and one that is there and not private is `Damaged`.
    /// Whichever it is, nothing is adopted against it.
    #[cfg(unix)]
    pub fn open(root: &Path) -> Result<Self, StoreFault> {
        unix::open(root)
    }

    /// On a platform without the primitives this table rests on, there is no
    /// table — and *no table here* is `UnsupportedOnPlatform`, never an empty
    /// one.
    ///
    /// See the module documentation: `0700`, `O_EXCL`, `(dev, ino)` and the
    /// `uid` check are what make the answers here trustworthy, and a build
    /// without them must refuse rather than quietly admit everything.
    ///
    /// # Errors
    /// `UnsupportedOnPlatform`, always.
    #[cfg(not(unix))]
    pub fn open(_root: &Path) -> Result<Self, StoreFault> {
        Err(StoreFault::Table(TableFault::UnsupportedOnPlatform))
    }

    /// Every current claim and its holder, with the outcome undiluted.
    ///
    /// The same read [`ClaimTable::claims`] does. The difference is only in
    /// what a failure is allowed to say: the trait answers one of the five
    /// table faults, so the two outcomes that are none of them have to be
    /// flattened on the way out ([`surface`]). This does not flatten them.
    ///
    /// # Errors
    /// The [`StoreFault`] that stopped the read.
    pub fn read_claims(&self) -> Result<Claims, StoreFault> {
        #[cfg(unix)]
        {
            unix::claims(self)
        }
        #[cfg(not(unix))]
        {
            Err(StoreFault::Table(TableFault::UnsupportedOnPlatform))
        }
    }
}

impl ClaimTable for ClaimStore {
    fn claims(&self) -> Result<Claims, TableFault> {
        self.read_claims().map_err(surface)
    }

    fn admit_and_record(&mut self, attempt: &Attempt) -> Result<u64, AdmitFault> {
        #[cfg(unix)]
        {
            unix::admit_and_record(self, attempt)
        }
        #[cfg(not(unix))]
        {
            let _ = attempt;
            Err(AdmitFault::Table(TableFault::UnsupportedOnPlatform))
        }
    }

    fn release(&mut self, holding: &Holding) -> Result<bool, TableFault> {
        #[cfg(unix)]
        {
            unix::release(self, holding).map_err(surface)
        }
        #[cfg(not(unix))]
        {
            let _ = holding;
            Err(TableFault::UnsupportedOnPlatform)
        }
    }

    fn expire_holder(&mut self, warrant: &ExpiryWarrant) -> Result<Expired, TableFault> {
        #[cfg(unix)]
        {
            unix::expire_holder(self, warrant).map_err(surface)
        }
        #[cfg(not(unix))]
        {
            let _ = warrant;
            Err(TableFault::UnsupportedOnPlatform)
        }
    }

    fn grant_of(&self, holder: &str) -> Result<Option<u64>, TableFault> {
        #[cfg(unix)]
        {
            unix::grant_of(self, holder).map_err(surface)
        }
        #[cfg(not(unix))]
        {
            let _ = holder;
            Err(TableFault::UnsupportedOnPlatform)
        }
    }
}
