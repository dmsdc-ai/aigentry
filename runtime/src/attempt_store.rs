//! The at-most-once gate in front of one attempt's external action (C09,
//! G05-06).
//!
//! One question, asked before anything leaves this machine: *has this attempt's
//! action already been started, and was it confirmed?* A file created with
//! `O_EXCL` and `fsync`ed, together with its parent directory, is the whole
//! mechanism — the creation either happened or it did not, and once it has
//! happened it is on the disk before the caller is told it may proceed.
//!
//! What is recorded is only that: a key, and a stage. **No payload, no prompt,
//! no credential and no provider name is ever written**, so there is nothing
//! here worth stealing and nothing to redact. The journal performs no action
//! itself, contacts nothing, and reads no setting.
//!
//! The key is `task` + `attempt` + `kind`, deliberately *not* the provider or
//! the request: a second attempt at the same work under a different provider or
//! a different prompt is the same attempt, and must not slip through a gate
//! keyed on something that changed.
//!
//! Every failure is conservative. An error never means "nothing here": a
//! caller that cannot read the record must not start the action, because a
//! damaged or unreadable record is exactly what a crash mid-start looks like.
//! Nothing is ever cleared, overwritten, deleted or chmod'd — uncertainty is
//! reported, never resolved by tidying it away.
//!
//! # The root must be trusted, and what that means
//!
//! The root must be a directory **no store and no lease owns**, held privately
//! by the user this process runs as: `open` refuses anything world- or
//! group-reachable, anything that is not already its own canonical path, and
//! anything carrying `writer::MARKER_NAME`. Identity, ownership and mode are
//! re-established before every operation, so a directory renamed or replaced
//! after `open` cannot receive records.
//!
//! What that does **not** cover, stated plainly:
//!
//! * **Anyone running as the owner can edit this journal.** Removing a
//!   reservation reopens its gate; removing a confirmation defeats "one
//!   confirmed success is not two". The owner-only mode bounds the exposure to
//!   that user and root, and that is the honest boundary: this is an
//!   at-most-once gate against **crashes and replays**, not against code
//!   running as the same user. A stronger claim needs a separate uid,
//!   append-only or immutable storage, or an external authority.
//! * **The fixed body is a format tag, not authentication.** It is unkeyed, so
//!   a same-uid actor can forge any record byte-for-byte. It detects torn
//!   writes and foreign files, and nothing more.
//! * **The identity re-check narrows a TOCTOU window; it does not close it.**
//!   A fully atomic answer needs `openat`, which the crate's
//!   `#![forbid(unsafe_code)]` rules out.
//!
//! # Recovery from `Pending`, and why there is no cleanup
//!
//! A crash between the action succeeding and `complete` landing leaves the gate
//! `Pending` for good. That is deliberate: this journal offers **no way to
//! clear or reopen a record**, because the state that looks most like "safe to
//! retry" is exactly the state of an action that did leave the machine.
//!
//! The safe procedure is therefore, in order:
//!
//! 1. A **trusted independent reconciliation** — C09, reading the receipts,
//!    the provider's own record, or the session evidence — establishes what
//!    actually happened. The journal cannot do this and never attempts it.
//! 2. If that reconciliation observed the action **succeed**, it calls
//!    [`Journal::complete`], which still works on a `Pending` gate. Nothing is
//!    cleared to do so; one record is added.
//! 3. If it could **not** determine the outcome, it calls
//!    [`Journal::record_unresolved`], which labels the gate so a later reader
//!    can tell "outcome still open" from "outcome adjudicated undeterminable"
//!    ([`Stage::Unresolved`]). The gate stays closed either way, and a *later*
//!    reconciliation that does establish success may still take step 2:
//!    [`Journal::complete`] is the one method that deliberately ignores
//!    `.unresolved`, a confirmation outranks an earlier adjudication
//!    ([`Stage::Completed`] is what `status` then reports), and the
//!    adjudication record is kept rather than replaced, so the evidence of
//!    what was once undeterminable survives the confirmation.
//! 4. If work must still be done, C09 creates a **new attempt** — a new key,
//!    and therefore a new gate. That is the only way past a stranded one.
//!
//! There is no step that re-executes the action and none that empties the
//! journal. An automatic reissue is not offered at any level of this API.
//!
//! Why not `writer::StoreLease`: a lease is mutual exclusion among live
//! holders, released when its holder exits — which is precisely what must *not*
//! happen here, since the record has to outlive the process that made it. Both
//! rest on the same kernel primitive, and this gate needs the durable half of
//! it (`O_EXCL` + `fsync`), not the advisory lock.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

/// Everything that can go wrong, as a reason rather than a message. No path,
/// no identifier and no caller text is carried: a log line gets the category.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JournalError {
    /// The directory offered as a root cannot hold this record.
    InvalidRoot(&'static str),
    /// A `task`, `attempt` or `kind` that is not a usable key component.
    InvalidIdentifier(&'static str),
    /// This gate was already taken: the action must not be started again.
    AlreadyStarted,
    /// A confirmation arrived for something that was never started here.
    NotStarted,
    /// One confirmed success is not two.
    AlreadyCompleted,
    /// This gate was already adjudicated undeterminable.
    AlreadyUnresolved,
    /// The record exists but cannot be believed. Never treat as absent.
    Corrupt(&'static str),
    /// The filesystem refused. Never treat as absent.
    Io(io::ErrorKind),
}

impl From<io::Error> for JournalError {
    fn from(error: io::Error) -> Self {
        JournalError::Io(error.kind())
    }
}

/// How far one gate has got. `Absent` is only ever reported when the record is
/// *known* not to be there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    Absent,
    Pending,
    Completed,
    /// Started, and a trusted independent reconciliation could not determine
    /// the outcome. Still started: never reopened, never cleared.
    Unresolved,
}

/// The exact bytes of each record. Fixed, so a short or torn write is
/// detectable, and content-free, so there is nothing in them to leak.
const RESERVED_BODY: &[u8] = b"aigentry-journal-v1 reserved\n";
const COMPLETED_BODY: &[u8] = b"aigentry-journal-v1 completed\n";
/// Written only by a trusted independent reconciliation that examined the
/// external action and could not determine its outcome. It is a *label on a
/// started gate*, never a reopening of one and never a completion.
const UNRESOLVED_BODY: &[u8] = b"aigentry-journal-v1 unresolved\n";

/// The longest a key component may be. Generous for real ids and far inside any
/// filesystem's name limit once three are joined.
const MAX_IDENTIFIER: usize = 64;

/// The key separator. Outside the identifier charset on purpose, so three
/// components can never be joined into a name two different keys share.
const SEPARATOR: char = '%';

/// A durable record of which attempts have started an external action.
///
/// Cheap to open and safe to hold: every method takes `&self`, touches only
/// the one file its key names, and keeps no cached answer — the disk is the
/// state, so two actors in two processes see the same thing.
#[derive(Debug)]
pub struct Journal {
    root: PathBuf,
    /// The root's identity as it was at `open`: device, inode, owner and mode.
    /// Re-checked before every operation, so a directory renamed or replaced
    /// afterwards cannot receive records. This narrows the window; it does not
    /// close it — a fully atomic answer needs `openat`, which the crate's
    /// `#![forbid(unsafe_code)]` rules out. See "trusted root" in the module
    /// documentation.
    identity: RootIdentity,
}

/// The three record paths for one key.
struct Records {
    reserved: PathBuf,
    completed: PathBuf,
    unresolved: PathBuf,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RootIdentity {
    dev: u64,
    ino: u64,
    uid: u32,
    mode: u32,
}

/// Accept only a key component that is bounded, printable, and cannot name
/// anything but itself: no separator, no traversal, no leading dot, no control
/// byte, nothing that could be read as a path.
fn identifier(value: &str) -> Result<(), JournalError> {
    if value.is_empty() {
        return Err(JournalError::InvalidIdentifier("empty"));
    }
    if value.len() > MAX_IDENTIFIER {
        return Err(JournalError::InvalidIdentifier("too long"));
    }
    if value.starts_with('.') {
        return Err(JournalError::InvalidIdentifier("leading dot"));
    }
    let ok = value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-');
    if !ok {
        return Err(JournalError::InvalidIdentifier("character not allowed"));
    }
    Ok(())
}

/// The four gates this journal knows. A kind is not free text.
///
/// Each is a separate act with its own evidence, and the key is
/// `task` + `attempt` + `kind`, so the kind is the only dimension that keeps
/// them apart: settling a session's creation says nothing about a submission
/// into it, and sharing one gate would let a reconciled creation close an open
/// submission or the reverse. One journaled submission per attempt follows
/// from that key, and is deliberate in this cut.
///
/// `stop` is the fourth, for D04 (task 1384, `../in/host6-store-v2.patch`),
/// and it is here for exactly the same reason: settling a create or a
/// submission never settles a stop, and the reverse. One journaled stop per
/// attempt follows from the same key, and is deliberate in this cut too.
/// This gate records that a stop was *attempted*; it is not evidence that a
/// session existed, was reached, or was stopped — see the note on giving a
/// gate back in `out/Store24.md`.
fn kind(value: &str) -> Result<(), JournalError> {
    match value {
        "provider" | "create" | "submit" | "stop" => Ok(()),
        _ => Err(JournalError::InvalidIdentifier("unknown kind")),
    }
}

/// `fsync` a directory, so a name created inside it survives a crash. Without
/// this the file's own `fsync` proves nothing: the entry pointing at it may
/// still be only in memory.
fn sync_dir(dir: &Path) -> Result<(), JournalError> {
    File::open(dir)?.sync_all()?;
    Ok(())
}

/// Inspect a directory offered, or already accepted, as a journal root.
///
/// One function for both, so `open` and every later operation ask exactly the
/// same question: is this a real, private, owner-only directory, and which
/// directory is it?
fn inspect_root(root: &Path) -> Result<RootIdentity, JournalError> {
    let meta = match fs::symlink_metadata(root) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Err(JournalError::InvalidRoot("does not exist"))
        }
        Err(error) => return Err(error.into()),
    };
    if meta.file_type().is_symlink() {
        return Err(JournalError::InvalidRoot("is a symlink"));
    }
    if !meta.is_dir() {
        return Err(JournalError::InvalidRoot("is not a directory"));
    }
    let mode = meta.permissions().mode() & 0o7777;
    if mode & 0o077 != 0 {
        return Err(JournalError::InvalidRoot("is reachable beyond its owner"));
    }
    Ok(RootIdentity {
        dev: meta.dev(),
        ino: meta.ino(),
        uid: meta.uid(),
        mode,
    })
}

/// Read one record and say what it is. A record that is present but not
/// exactly what this journal writes is `Corrupt`, never absent.
fn record(path: &Path, expected: &[u8]) -> Result<bool, JournalError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    if meta.file_type().is_symlink() {
        return Err(JournalError::Corrupt("record is a symlink"));
    }
    if !meta.is_file() {
        return Err(JournalError::Corrupt("record is not a regular file"));
    }
    if meta.len() != expected.len() as u64 {
        // A short or torn write, or something else entirely. Either way the
        // record cannot be believed and the action must not be restarted.
        return Err(JournalError::Corrupt("record has the wrong length"));
    }
    if fs::read(path)? != expected {
        return Err(JournalError::Corrupt("record body is not this journal's"));
    }
    Ok(true)
}

/// What all three of one key's records say, read in one place.
///
/// Every method asks this one question and then decides only what to *do*
/// about the answer. Deriving a subset by hand per method is how `reserve`
/// came to ignore `.unresolved` while `status` refused it, so there is exactly
/// one reader (J2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Triple {
    reserved: bool,
    completed: bool,
    unresolved: bool,
}

impl Triple {
    /// A record this journal could never have written on its own: something
    /// that follows a reservation, with no reservation. Reachable without any
    /// tampering — an incomplete copy or restore of the journal directory, a
    /// partial sync, filesystem damage — because the three files are separate
    /// and nothing couples their survival.
    ///
    /// Every method gives the same answer to it, so a damaged store is never
    /// read as a fresh start and the orphan is never masked by writing the
    /// reservation that was missing.
    fn orphaned(&self) -> Option<&'static str> {
        if self.completed && !self.reserved {
            Some("completed without a reservation")
        } else if self.unresolved && !self.reserved {
            Some("unresolved without a reservation")
        } else {
            None
        }
    }
}

/// Read all three records for one key. A record that is present but not
/// exactly what this journal writes stops this here, as damage, for every
/// caller — none of them may read past corruption.
fn inspect(r: &Records) -> Result<Triple, JournalError> {
    Ok(Triple {
        reserved: record(&r.reserved, RESERVED_BODY)?,
        completed: record(&r.completed, COMPLETED_BODY)?,
        unresolved: record(&r.unresolved, UNRESOLVED_BODY)?,
    })
}

/// Create one record durably, or report that it is already there.
///
/// `create_new` is the gate: the kernel decides who wins, once, and the loser
/// is told so rather than overwriting the winner. Nothing is written until the
/// name is ours, and the caller is not told it may proceed until both the file
/// and the directory entry are on the disk.
fn create_record(path: &Path, parent: &Path, body: &[u8]) -> Result<bool, JournalError> {
    let mut file = match OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    file.write_all(body)?;
    file.sync_all()?;
    sync_dir(parent)?;
    Ok(true)
}

impl Journal {
    /// Open an existing, canonical, private directory as a journal root.
    ///
    /// The root is the caller's to provide and this never makes one: creating
    /// it would mean a typo silently gets its own empty journal, in which every
    /// attempt looks unstarted. It is also never resolved on the caller's
    /// behalf — a path that is a symlink, or that is not already its own
    /// canonical form, is refused rather than followed, so the directory a
    /// record lands in is the directory that was named. Nothing about it is
    /// modified: no creation, no `chmod`, no cleanup.
    pub fn open(root: &Path) -> Result<Journal, JournalError> {
        if !root.is_absolute() {
            return Err(JournalError::InvalidRoot("not an absolute path"));
        }
        let identity = inspect_root(root)?;
        let canonical = fs::canonicalize(root)?;
        if canonical != root {
            return Err(JournalError::InvalidRoot("is not already canonical"));
        }
        // Separation from managed storage: a journal's extra files inside a
        // store directory are outside what the store's own readers and
        // manifest completeness expect (G09), so a lease-governed directory is
        // refused outright rather than quietly polluted.
        match fs::symlink_metadata(canonical.join(crate::writer::MARKER_NAME)) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
            Ok(_) => return Err(JournalError::InvalidRoot("is a lease-governed store")),
        }
        Ok(Journal {
            root: canonical,
            identity,
        })
    }

    /// Re-establish that the root is still the very directory that was opened,
    /// still a private directory, and still owned by the same user — before any
    /// record under it is created or believed.
    fn revalidate(&self) -> Result<(), JournalError> {
        let now = inspect_root(&self.root)?;
        if now != self.identity {
            return Err(JournalError::InvalidRoot(
                "is no longer the directory that was opened",
            ));
        }
        Ok(())
    }

    /// The two record paths for one key. Both components are validated first,
    /// so nothing a caller supplies can name a path at all, let alone one
    /// outside the root.
    fn paths(&self, task: &str, attempt: &str, gate: &str) -> Result<Records, JournalError> {
        identifier(task)?;
        identifier(attempt)?;
        kind(gate)?;
        // Identity, separation, ownership and permissions are re-established
        // here, so every public method revalidates before it creates or
        // believes anything — not once, at `open`.
        self.revalidate()?;
        let stem = format!("{task}{SEPARATOR}{attempt}{SEPARATOR}{gate}");
        Ok(Records {
            reserved: self.root.join(format!("{stem}.reserved")),
            completed: self.root.join(format!("{stem}.completed")),
            unresolved: self.root.join(format!("{stem}.unresolved")),
        })
    }

    /// Take this gate, durably, **before** the external action is started.
    ///
    /// On `Ok` the caller — and only this caller — may proceed: the record is
    /// on the disk, so a crash in the next instant still leaves the attempt
    /// visibly started. Every other answer means do not start it. A replay,
    /// whether by another actor or by the same code after a restart, is
    /// `AlreadyStarted`: no second record, no overwrite, no extra work.
    ///
    /// **Only an all-absent triple is a fresh start.** Anything else — a
    /// confirmation, an adjudication, a damaged record, or any of them without
    /// the reservation that must precede them — is refused *before* the create,
    /// both because a damaged store is not a licence to act twice and because
    /// creating the missing reservation would convert the orphan `status` is
    /// built to catch into a clean-looking pair.
    pub fn reserve(&self, task: &str, attempt: &str, gate: &str) -> Result<(), JournalError> {
        let r = self.paths(task, attempt, gate)?;
        // Ask about the existing records first only to report *why* the start
        // is refused; the decision between two live callers is `create_new`'s,
        // below, which is atomic.
        self.refuse_unless_startable(&inspect(&r)?)?;
        if !create_record(&r.reserved, &self.root, RESERVED_BODY)? {
            return Err(JournalError::AlreadyStarted);
        }
        // Those checks are not atomic with the create: another actor could
        // confirm or adjudicate this gate in between, and `create_new` would
        // still have succeeded on a fresh reservation. Asking again now closes
        // it — whichever record appeared is visible by this point, and the
        // caller is refused before it is told to proceed. The reservation just
        // created is **not** removed: nothing here ever deletes, and the pair
        // is reported honestly by `status`.
        let after = inspect(&r)?;
        if after.completed {
            return Err(JournalError::AlreadyCompleted);
        }
        if after.unresolved {
            return Err(JournalError::AlreadyUnresolved);
        }
        // The record landed; say so only while the root is still the directory
        // it was meant to land in. A root replaced during the write means this
        // reservation may not be the one a later reader will see, and an
        // uncertain reservation must not read as permission to act.
        self.revalidate()?;
        Ok(())
    }

    /// The triple a fresh start requires, and the exact refusal for each way it
    /// can fail. Corruption first: an impossible pair is damage, and naming it
    /// "already started" would invite a caller to treat it as ordinary.
    fn refuse_unless_startable(&self, t: &Triple) -> Result<(), JournalError> {
        if let Some(reason) = t.orphaned() {
            return Err(JournalError::Corrupt(reason));
        }
        if t.completed {
            return Err(JournalError::AlreadyCompleted);
        }
        if t.unresolved {
            return Err(JournalError::AlreadyUnresolved);
        }
        if t.reserved {
            return Err(JournalError::AlreadyStarted);
        }
        Ok(())
    }

    /// Record that this gate's action is confirmed finished. Only ever called
    /// after a success that was actually observed — the journal takes the
    /// caller's word for that and does nothing else with it.
    ///
    /// **This is the one method that deliberately ignores a record**, and after
    /// J1 the only one: an `Unresolved` gate may still be confirmed, because
    /// that is step 2 of the documented C09 recovery — a trusted reconciliation
    /// that went on to observe the action succeed. A confirmation therefore
    /// takes precedence over an earlier adjudication (`status` reads
    /// `Completed`), nothing is cleared to do so, and the `.unresolved` record
    /// stays on the disk as evidence of what was adjudicated and when.
    ///
    /// Ignoring it is not reading past it: a `.unresolved` that is *damaged*
    /// still stops this call, like every other unreadable record.
    pub fn complete(&self, task: &str, attempt: &str, gate: &str) -> Result<(), JournalError> {
        let r = self.paths(task, attempt, gate)?;
        let before = inspect(&r)?;
        if let Some(reason) = before.orphaned() {
            return Err(JournalError::Corrupt(reason));
        }
        if !before.reserved {
            return Err(JournalError::NotStarted);
        }
        if before.completed {
            return Err(JournalError::AlreadyCompleted);
        }
        if !create_record(&r.completed, &self.root, COMPLETED_BODY)? {
            return Err(JournalError::AlreadyCompleted);
        }
        self.revalidate()?;
        Ok(())
    }

    /// Record that a trusted independent reconciliation examined this started
    /// gate and could **not** determine the action's outcome.
    ///
    /// This is a label, not an exit. It never reopens the gate — `reserve`
    /// still refuses — and it is not a completion. Its only purpose is to let
    /// `status` tell "started, outcome still open" from "started, outcome
    /// adjudicated as undeterminable", which is what a G06 resume decision
    /// needs. Like everything here it is at-most-once and removes nothing.
    pub fn record_unresolved(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
    ) -> Result<(), JournalError> {
        let r = self.paths(task, attempt, gate)?;
        let before = inspect(&r)?;
        if let Some(reason) = before.orphaned() {
            return Err(JournalError::Corrupt(reason));
        }
        if !before.reserved {
            return Err(JournalError::NotStarted);
        }
        if before.completed {
            return Err(JournalError::AlreadyCompleted);
        }
        if before.unresolved {
            return Err(JournalError::AlreadyUnresolved);
        }
        if !create_record(&r.unresolved, &self.root, UNRESOLVED_BODY)? {
            return Err(JournalError::AlreadyUnresolved);
        }
        self.revalidate()?;
        Ok(())
    }

    /// How far this gate has got. `Absent` only when both records are known to
    /// be missing; anything unreadable is an error, because an unreadable
    /// record is what a crash mid-start looks like.
    pub fn status(&self, task: &str, attempt: &str, gate: &str) -> Result<Stage, JournalError> {
        let t = inspect(&self.paths(task, attempt, gate)?)?;
        // A record with nothing that started it is impossible by this
        // journal's own writing order, so it is damage — a removed or
        // never-copied reservation, or a foreign file — and must not be
        // dressed up as a clean stage. Every method refuses the same pairs.
        if let Some(reason) = t.orphaned() {
            return Err(JournalError::Corrupt(reason));
        }
        // A confirmation outranks an adjudication: see `complete`.
        if t.completed {
            return Ok(Stage::Completed);
        }
        if t.unresolved {
            return Ok(Stage::Unresolved);
        }
        if t.reserved {
            return Ok(Stage::Pending);
        }
        Ok(Stage::Absent)
    }
}
