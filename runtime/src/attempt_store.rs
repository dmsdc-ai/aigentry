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
    /// This gate's action was already recorded as leaving. One departure is
    /// not two, and a second is never written as a first (store9).
    AlreadyDispatched,
    /// A departure mark was asked for on a row that carries no write-ahead
    /// promise (store12 fix a). The mark means nothing without the promise —
    /// a reader cannot tell "no departure" from "a caller that never records
    /// departures" — so it is refused rather than written misleadingly.
    PromiseMissing,
    /// A binding digest is already on the disk for this key and is not the one
    /// offered. A binding is written once and never rewritten (store10).
    BindingAlreadyWritten,
    /// A create receipt is already on the disk for this key and disagrees with
    /// the one offered. The **field** that differs is named; the values are
    /// not, here or anywhere else this error travels (store11).
    ReceiptDiffers(&'static str),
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

/// The length of a binding digest, in bytes. Fixed: the journal accepts one
/// size and one size only, so a short or padded value is damage rather than a
/// different binding (store10).
pub const BINDING_BYTES: usize = 32;

/// Whether the identity a caller would act through is the identity recorded at
/// creation (store13 c).
///
/// The comparison is performed **here**, not by the caller: the session
/// adapter hands over the identity it is about to use and receives one of
/// these three answers. It never reads the recorded values, so it cannot
/// accidentally put them on the wire, and it cannot get the comparison subtly
/// wrong in one of several call sites.
///
/// `Differs` names the **field** and never either value — not the recorded one
/// and not the offered one — so a refusal can say "not performed: identity
/// differs" and name what changed without disclosing a host, a machine or a
/// session id (amendment 7).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Identity {
    /// Every field of the offered identity is the recorded one.
    Matches,
    /// They disagree. The first differing field, in the receipt's own fixed
    /// order: host, machine, session, generation.
    Differs(&'static str),
    /// There is no create receipt for this attempt. Its own answer, and never
    /// read as agreement: nothing was recorded, so nothing is owned
    /// (amendment 10). Damage is never reported here — an unreadable receipt
    /// is `Corrupt`, as everywhere else.
    Unbound,
}

/// Whether this row was taken for the binding the caller is holding (store10).
///
/// The digest itself is opaque to this journal: the entry computes it over
/// host, machine, session id, generation, action and the text or marker
/// digest, and nothing here interprets, decomposes, logs or returns it. The
/// only question answered is equality with a digest the caller already has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Binding {
    /// This row carries exactly the digest offered.
    Matches,
    /// This row carries a digest, and it is a different one. Phase 2 of
    /// another host, machine, session, generation, action or text.
    Differs,
    /// This row carries no digest — it was taken by a caller that binds
    /// nothing, or before bindings existed, or it was never taken at all.
    /// **`Unbound` never matches anything**, which is the controller's rule.
    Unbound,
}

/// The create receipt: who this attempt's session was created as (store11,
/// amendment 10).
///
/// The first and only **value** record this journal holds. Everything else
/// here is presence and absence, deliberately; this one exists because
/// ownership has to be decided by a later process from something other than
/// the caller's word, and because the generation at creation has to be
/// auditable — which store10's digest, being a digest, cannot make it.
///
/// The journal does not interpret these values either: it stores them, returns
/// them unchanged, and compares them for equality. Deciding ownership from
/// them, against the adapter's current identity answer, is the entry's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Receipt {
    pub host: String,
    pub machine: String,
    pub session: String,
    /// The generation the session was created at. A `u64` because that is what
    /// a generation is everywhere else in this crate.
    pub generation: u64,
}

/// Whether this gate's action can have left this machine at all (store9,
/// fixed in store12).
///
/// A separate question from [`Stage`], and deliberately not a fifth stage: a
/// stage is what the gate *is*, and every existing reader matches on it
/// exhaustively. Asking this one is additive — a caller that does not ask sees
/// exactly what it saw before.
///
/// **The guarantee, stated as it is.** `NotSent` is answered only for a row
/// that carries the write-ahead promise and no departure mark. It is **true**
/// only for a caller that marks the departure *before* it performs the IO. A
/// caller that marks it after will, if it is stopped in between, leave a row
/// that answers `NotSent` for something that was in fact sent. That is a
/// misuse of this API and not a case it can detect: the records cannot tell
/// the two orders apart, and this type does not pretend otherwise. The misuse
/// is pinned by name in `journal_recovery.rs`
/// (`store12_b_marking_after_the_io_is_a_named_misuse…`) so that no reader
/// takes the shorter sentence on trust.
///
/// Under split-phase the engine has no departure moment of its own, so rows
/// reserved for an action a product adapter performs carry no promise and are
/// covered by amendment 8 (unresolved), not by `NotSent`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dispatch {
    /// Provably nothing left, *within the guarantee above*: either the gate
    /// was never taken, or it was taken with the promise and no departure is
    /// recorded.
    NotSent,
    /// A departure is recorded. The action may have been performed and its
    /// answer lost; only evidence settles that, and nothing here ever does.
    Sent,
    /// The row carries no promise — a caller that does not make one, a row
    /// reserved through [`reserve`](Journal::reserve),
    /// [`reserve_slot`](Journal::reserve_slot) or
    /// [`reserve_bound`](Journal::reserve_bound), or a row from before this
    /// record existed. Possibly sent: never reported as `NotSent`, because
    /// the absence of a record nobody promised to write proves nothing.
    Unknown,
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
/// store9. Written by `reserve_write_ahead` before the reservation, as the
/// caller's durable promise that a departure will be recorded before the
/// action is performed. Without it the absence of a departure means nothing.
const PROMISED_BODY: &[u8] = b"aigentry-journal-v1 write-ahead\n";
/// store9. Written after every refusal check and immediately before the IO:
/// "the action is now leaving". Never removed, never contradicted.
const DISPATCHED_BODY: &[u8] = b"aigentry-journal-v1 dispatched\n";
/// store10. The one record whose body is not fixed: this header, then the
/// binding as exactly 64 lowercase hex characters, then a newline. The header
/// and the length are what make a torn or foreign write detectable, and the
/// hex is the only caller-supplied content this journal ever holds — opaque,
/// fixed-size, never interpreted.
const BINDING_HEAD: &[u8] = b"aigentry-journal-v1 binding\n";
/// store11. The header of a create receipt. What follows is one `name value`
/// line per field, in this fixed order, each value one line of printable
/// ASCII; anything else is unreadable.
const RECEIPT_HEAD: &str = "aigentry-journal-v1 create-receipt";
/// The longest a receipt value may be. Generous for a host or session id and
/// short enough that a receipt is one small write.
const MAX_RECEIPT_VALUE: usize = 256;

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

/// The record paths for one key.
struct Records {
    reserved: PathBuf,
    completed: PathBuf,
    unresolved: PathBuf,
    /// store10: the one opaque digest this row was reserved for.
    binding: PathBuf,
    /// store9/store12: the caller's durable promise to mark a departure
    /// before performing the action.
    promised: PathBuf,
    /// store9/store12: the departure mark itself.
    dispatched: PathBuf,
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
/// `stop-unenforced` is the fifth, for Wave17Review (b) / task 1384 Part B
/// item 6: a stop the rule lets proceed **with no current enforceable
/// evidence** is a materially different act from one taken with it, and today
/// both land on the identically shaped `stop` row, so the trade cannot be
/// audited after the fact. It is a separate kind and not a field because this
/// port carries no payload — the kind string is the only place the
/// distinction can live (`in/host14/host14b-store-request.md`).
///
/// This journal has no cross-kind rule for any pair of kinds and gains none
/// here: "one journaled stop per attempt" is the entry's gate, and it stays
/// expressible because both kinds are readable over the same attempt before
/// either is reserved. What this file guarantees is what it guarantees for
/// every other kind — the two gates are independent, and a journal written
/// before this kind existed reads it as `Absent` without being migrated,
/// rewritten or truncated.
///
/// What is *not* here: the armed-at-declaration generation. It cannot travel
/// through a port with no payload, and it is not meant to — under amendment 10
/// it lives in the create receipt ([`Journal::write_receipt`]), which is where
/// it becomes auditable, and the binding digest of store10 covers it for
/// equality.
///
/// store11, amendment 11. `confirm_stop`, `detach` and `release` join
/// `create`, `submit`, `deliver` and `stop`: each is a separate act with its
/// own evidence, and the three-leg wind-down rule needs them told apart —
/// settling a detach must not settle a release, and a confirmation is not the
/// stop it confirms. `read` is deliberately **not** a kind (amendment 4) and
/// stays the example of one in the tests. `provider` and `stop-unenforced`
/// keep their places: the first predates the session seam, the second is
/// store8's, and amendment 11's list is about the session verbs, not a
/// replacement for the whole set.
fn kind(value: &str) -> Result<(), JournalError> {
    match value {
        "provider" | "create" | "submit" | "stop" | "stop-unenforced" | "deliver"
        | "confirm_stop" | "detach" | "release" => Ok(()),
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
    /// store10. `None` is "no digest on the disk", which is `Unbound`; a
    /// digest that is there but cannot be read is never `None` — `inspect`
    /// fails instead, so no caller can mistake damage for an unbound row.
    binding: Option<[u8; BINDING_BYTES]>,
    /// store9/store12: this row's caller promised to mark the departure
    /// before performing the action.
    promised: bool,
    /// store9/store12: the departure was marked.
    dispatched: bool,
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
        } else if self.dispatched && !self.reserved {
            Some("dispatched without a reservation")
        } else if self.dispatched && !self.promised {
            // store12 fix (a). `mark_dispatched` refuses to write a departure
            // mark without the promise, so a row that has one anyway was not
            // written by this code: an incomplete copy that brought the
            // departure but not the promise, or tampering. Either way the row
            // cannot be read — `NotSent` would be a lie about it and `Sent`
            // would believe a record whose precondition is missing.
            Some("dispatched without a write-ahead promise")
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
        binding: read_binding(&r.binding)?,
        promised: record(&r.promised, PROMISED_BODY)?,
        dispatched: record(&r.dispatched, DISPATCHED_BODY)?,
    })
}

/// Read the binding digest of one key (store10).
///
/// Absent is `None` — no digest, which is `Unbound`. Present is believed only
/// if it is exactly the header, 64 lowercase hex characters and a newline;
/// anything else is `Corrupt`, because a binding that cannot be read must
/// never be answered as "not bound" or as a match.
fn read_binding(path: &Path) -> Result<Option<[u8; BINDING_BYTES]>, JournalError> {
    let body = match fs::read(path) {
        Ok(body) => body,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let damaged = JournalError::Corrupt("binding record is not a digest");
    if body.len() != BINDING_HEAD.len() + BINDING_BYTES * 2 + 1
        || !body.starts_with(BINDING_HEAD)
        || body.last() != Some(&b'\n')
    {
        return Err(damaged);
    }
    let hex = &body[BINDING_HEAD.len()..body.len() - 1];
    let mut out = [0u8; BINDING_BYTES];
    for (byte, pair) in out.iter_mut().zip(hex.chunks_exact(2)) {
        let nibble = |c: u8| match c {
            b'0'..=b'9' => Some(c - b'0'),
            b'a'..=b'f' => Some(c - b'a' + 10),
            _ => None,
        };
        match (nibble(pair[0]), nibble(pair[1])) {
            (Some(high), Some(low)) => *byte = (high << 4) | low,
            _ => return Err(damaged),
        }
    }
    Ok(Some(out))
}

/// One receipt value: one line of printable ASCII, never empty, bounded.
///
/// A newline would make one value look like two fields, a tab or a control
/// character would garble any log that ever prints it, and an unbounded value
/// would make a receipt an unbounded write. None of them is a receipt.
fn receipt_value(value: &str) -> Result<(), JournalError> {
    if value.is_empty() {
        return Err(JournalError::InvalidIdentifier("empty receipt value"));
    }
    if value.len() > MAX_RECEIPT_VALUE {
        return Err(JournalError::InvalidIdentifier("receipt value too long"));
    }
    if !value.bytes().all(|b| (0x20..0x7f).contains(&b)) {
        return Err(JournalError::InvalidIdentifier(
            "receipt value is not one line of printable ASCII",
        ));
    }
    Ok(())
}

/// The exact bytes of one create receipt.
fn receipt_body(r: &Receipt) -> Vec<u8> {
    format!(
        "{RECEIPT_HEAD}\nhost {}\nmachine {}\nsession {}\ngeneration {}\n",
        r.host, r.machine, r.session, r.generation
    )
    .into_bytes()
}

/// The first field in which two receipts differ, by name only. Fixed order,
/// so the answer does not depend on which write happened first.
/// One entry name from the journal root, as text — or damage (store13 a).
///
/// Wave25Review Group 2 found `unsettled_slots` skipping a name it could not
/// read (`let Some(name) = name.to_str() else { continue }`): a row called
/// `t%a%deliver%sl\xffot.reserved` — a legal filename on ext4 that no caller
/// of this journal can name, since `identifier()` admits only
/// `[A-Za-z0-9._-]` — was never listed, never validated, and the delivery
/// read settled. A list that silently omits an unreadable row is read as
/// "nothing is open", which is the one thing that answer must never say.
///
/// So an unreadable name fails the whole answer. It is **not** dismissed as
/// belonging to some other gate either: deciding that would mean matching a
/// prefix against the very name this function has just said it cannot read.
///
/// Extracted as a function because the decision must be testable without a
/// filesystem that accepts such a name — APFS, where this is built, rejects
/// one with `EPERM`, so the integration case cannot always create it.
fn readable_name(raw: &std::ffi::OsStr) -> Result<&str, JournalError> {
    raw.to_str().ok_or(JournalError::Corrupt(
        "a name in the journal root cannot be read",
    ))
}

fn differing_field(existing: &Receipt, offered: &Receipt) -> Option<&'static str> {
    if existing.host != offered.host {
        return Some("host");
    }
    if existing.machine != offered.machine {
        return Some("machine");
    }
    if existing.session != offered.session {
        return Some("session");
    }
    if existing.generation != offered.generation {
        return Some("generation");
    }
    None
}

/// Read one create receipt. `None` is "there is none", which is its own
/// answer; anything present that is not exactly a receipt is damage, and is
/// never reported as "no receipt".
fn read_receipt(path: &Path) -> Result<Option<Receipt>, JournalError> {
    let body = match fs::read(path) {
        Ok(body) => body,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let damaged = || JournalError::Corrupt("create receipt is unreadable");
    let text = String::from_utf8(body).map_err(|_| damaged())?;
    let mut lines = text.lines();
    if lines.next() != Some(RECEIPT_HEAD) {
        return Err(damaged());
    }
    fn field<'a>(lines: &mut std::str::Lines<'a>, name: &str) -> Result<&'a str, JournalError> {
        let damaged = || JournalError::Corrupt("create receipt is unreadable");
        let line = lines.next().ok_or_else(damaged)?;
        let value = line
            .strip_prefix(name)
            .and_then(|v| v.strip_prefix(' '))
            .ok_or_else(damaged)?;
        receipt_value(value).map_err(|_| damaged())?;
        Ok(value)
    }
    let host = field(&mut lines, "host")?.to_string();
    let machine = field(&mut lines, "machine")?.to_string();
    let session = field(&mut lines, "session")?.to_string();
    let generation: u64 = field(&mut lines, "generation")?
        .parse()
        .map_err(|_| damaged())?;
    if lines.next().is_some() || !text.ends_with('\n') {
        return Err(damaged());
    }
    Ok(Some(Receipt {
        host,
        machine,
        session,
        generation,
    }))
}

/// The exact bytes of one binding record.
fn binding_body(value: &[u8; BINDING_BYTES]) -> Vec<u8> {
    let mut body = Vec::with_capacity(BINDING_HEAD.len() + BINDING_BYTES * 2 + 1);
    body.extend_from_slice(BINDING_HEAD);
    for byte in value {
        body.extend_from_slice(format!("{byte:02x}").as_bytes());
    }
    body.push(b'\n');
    body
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
        self.paths_at(task, attempt, gate, None)
    }

    /// The same, for a key with a fourth component (a *slot*).
    ///
    /// Store33: one row per attempt is right for a creation, a submission or a
    /// stop and wrong for a delivery — several deliveries into one session are
    /// legitimate, and each needs its own row. The slot is the entry's own
    /// label for one delivery and is validated exactly like a task or an
    /// attempt, so a three-component key and a four-component one can never
    /// collide: `%` separates them and no identifier may contain it.
    fn paths_at(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
        slot: Option<&str>,
    ) -> Result<Records, JournalError> {
        identifier(task)?;
        identifier(attempt)?;
        kind(gate)?;
        if let Some(slot) = slot {
            identifier(slot)?;
        }
        // Identity, separation, ownership and permissions are re-established
        // here, so every public method revalidates before it creates or
        // believes anything — not once, at `open`.
        self.revalidate()?;
        let stem = match slot {
            None => format!("{task}{SEPARATOR}{attempt}{SEPARATOR}{gate}"),
            Some(slot) => {
                format!("{task}{SEPARATOR}{attempt}{SEPARATOR}{gate}{SEPARATOR}{slot}")
            }
        };
        Ok(Records {
            reserved: self.root.join(format!("{stem}.reserved")),
            completed: self.root.join(format!("{stem}.completed")),
            unresolved: self.root.join(format!("{stem}.unresolved")),
            binding: self.root.join(format!("{stem}.binding")),
            promised: self.root.join(format!("{stem}.writeahead")),
            dispatched: self.root.join(format!("{stem}.dispatched")),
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
        self.reserve_in(&r)
    }

    /// `reserve` once the key has been validated and resolved. Every public
    /// form — with a slot, with a binding, or neither — goes through this one
    /// body, so there is one reservation rule and not several.
    fn reserve_in(&self, r: &Records) -> Result<(), JournalError> {
        // Ask about the existing records first only to report *why* the start
        // is refused; the decision between two live callers is `create_new`'s,
        // below, which is atomic.
        self.refuse_unless_startable(&inspect(r)?)?;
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
        let after = inspect(r)?;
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
        self.complete_in(&r)
    }

    /// `complete` once the key has been validated and resolved.
    fn complete_in(&self, r: &Records) -> Result<(), JournalError> {
        let before = inspect(r)?;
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
        self.record_unresolved_in(&r)
    }

    /// `record_unresolved` once the key has been validated and resolved.
    fn record_unresolved_in(&self, r: &Records) -> Result<(), JournalError> {
        let before = inspect(r)?;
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
        self.stage_of(&self.paths(task, attempt, gate)?)
    }

    /// Take this gate and bind it, once and for all, to one opaque digest
    /// (store10).
    ///
    /// The binding record is written *before* the reservation, so a reserved
    /// row is never unbound by accident. A binding left alone by a crash is
    /// not damage — nothing was started — and the same digest may finish the
    /// job later; a *different* digest may not, because a binding is never
    /// rewritten (`BindingAlreadyWritten`).
    pub fn reserve_bound(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
        value: &[u8; BINDING_BYTES],
    ) -> Result<(), JournalError> {
        let r = self.paths(task, attempt, gate)?;
        self.reserve_bound_in(&r, Some(value))
    }

    /// `reserve`, with or without a binding, once the key is resolved.
    fn reserve_bound_in(
        &self,
        r: &Records,
        value: Option<&[u8; BINDING_BYTES]>,
    ) -> Result<(), JournalError> {
        if let Some(value) = value {
            let before = inspect(r)?;
            self.refuse_unless_startable(&before)?;
            match before.binding {
                Some(existing) if existing != *value => {
                    return Err(JournalError::BindingAlreadyWritten)
                }
                Some(_) => {}
                None => {
                    if !create_record(&r.binding, &self.root, &binding_body(value))? {
                        // Somebody wrote one between the read and the create.
                        // Whoever it was, it is theirs now unless it is ours.
                        if read_binding(&r.binding)?.as_ref() != Some(value) {
                            return Err(JournalError::BindingAlreadyWritten);
                        }
                    }
                }
            }
        }
        self.reserve_in(r)
    }

    /// Does this row carry exactly the binding the caller is holding?
    ///
    /// Read-only: it writes nothing, clears nothing and reveals nothing. A row
    /// with no digest is `Unbound` and matches nothing; a digest that cannot
    /// be read is `Corrupt`, never `Unbound`.
    pub fn binding(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
        value: &[u8; BINDING_BYTES],
    ) -> Result<Binding, JournalError> {
        let r = self.paths(task, attempt, gate)?;
        self.binding_in(&r, value)
    }

    fn binding_in(
        &self,
        r: &Records,
        value: &[u8; BINDING_BYTES],
    ) -> Result<Binding, JournalError> {
        let t = inspect(r)?;
        if let Some(reason) = t.orphaned() {
            return Err(JournalError::Corrupt(reason));
        }
        Ok(match t.binding {
            None => Binding::Unbound,
            Some(existing) if existing == *value => Binding::Matches,
            Some(_) => Binding::Differs,
        })
    }

    /// The path of one attempt's create receipt.
    ///
    /// It lives in the journal's **own root**, beside the gate records, under
    /// a name no gate can take: a gate stem always carries a kind, so
    /// `task%attempt.receipt` can never collide with `task%attempt%kind.*`.
    /// A second directory would need its own identity, ownership and
    /// permission checks — `inspect_root` already does exactly that for this
    /// one, and `revalidate` re-establishes it on every call.
    fn receipt_path(&self, task: &str, attempt: &str) -> Result<PathBuf, JournalError> {
        identifier(task)?;
        identifier(attempt)?;
        self.revalidate()?;
        Ok(self
            .root
            .join(format!("{task}{SEPARATOR}{attempt}.receipt")))
    }

    /// Write this attempt's create receipt, once (store11, amendment 10).
    ///
    /// Called by phase 2 of `create`, after the session really exists. Writing
    /// the same receipt again is not a second write and is `Ok`; writing a
    /// *different* one is `ReceiptDiffers`, naming the first field that
    /// differs and printing no value. A receipt is never rewritten and never
    /// cleared, and damage is refused rather than overwritten.
    pub fn write_receipt(
        &self,
        task: &str,
        attempt: &str,
        value: &Receipt,
    ) -> Result<(), JournalError> {
        receipt_value(&value.host)?;
        receipt_value(&value.machine)?;
        receipt_value(&value.session)?;
        let path = self.receipt_path(task, attempt)?;
        if let Some(existing) = read_receipt(&path)? {
            return match differing_field(&existing, value) {
                Some(field) => Err(JournalError::ReceiptDiffers(field)),
                None => Ok(()),
            };
        }
        if !create_record(&path, &self.root, &receipt_body(value))? {
            // Somebody wrote one between the read and the create.
            return match read_receipt(&path)?
                .as_ref()
                .and_then(|e| differing_field(e, value))
            {
                Some(field) => Err(JournalError::ReceiptDiffers(field)),
                None => Ok(()),
            };
        }
        self.revalidate()?;
        Ok(())
    }

    /// This attempt's create receipt, or `None` if there is none.
    ///
    /// `None` is its own answer and the entry reads it as "not owned". A
    /// receipt that cannot be read is `Corrupt`, never `None`.
    pub fn receipt(&self, task: &str, attempt: &str) -> Result<Option<Receipt>, JournalError> {
        read_receipt(&self.receipt_path(task, attempt)?)
    }

    /// Compare the identity a caller would act through with the one recorded
    /// at creation (store13 c, amendment 7).
    ///
    /// This exists so the session adapter does not do the comparison itself.
    /// It hands over what it is about to use and gets [`Identity`] back: the
    /// recorded values never leave this journal, and `Differs` names the field
    /// only. No receipt is [`Identity::Unbound`] — its own answer, never
    /// agreement. An unreadable receipt is damage, as it is for
    /// [`receipt`](Self::receipt).
    pub fn identity(
        &self,
        task: &str,
        attempt: &str,
        offered: &Receipt,
    ) -> Result<Identity, JournalError> {
        match self.receipt(task, attempt)? {
            None => Ok(Identity::Unbound),
            Some(recorded) => match differing_field(&recorded, offered) {
                None => Ok(Identity::Matches),
                Some(field) => Ok(Identity::Differs(field)),
            },
        }
    }

    /// Take this gate exactly as [`reserve`](Self::reserve) does, and promise
    /// that a departure will be recorded before the action is performed
    /// (store9, from `in/Host15.md`).
    ///
    /// The promise is a record of its own, written *before* the reservation,
    /// so a reservation never exists without it: the absence of a departure is
    /// then a fact about this gate and not a fact about which code wrote it. A
    /// promise left on its own by a crash before the reservation says nothing
    /// happened, which is true — nothing had been performed yet — so it is not
    /// damage and does not block a later fresh start.
    ///
    /// A caller using this owes [`mark_dispatched`](Self::mark_dispatched)
    /// immediately before the IO, after every refusal check. See
    /// [`Dispatch`] for exactly what the answer is worth if it does not.
    pub fn reserve_write_ahead(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
    ) -> Result<(), JournalError> {
        let r = self.paths(task, attempt, gate)?;
        self.reserve_write_ahead_in(&r, None)
    }

    /// The same for one slot of this gate, with the optional binding digest
    /// `reserve_slot` takes (store12 fix d): this is the shape the entry line
    /// asked for in `in/host16-store-request.md` — one delivery per slot, with
    /// the promise and the binding written before the row is taken.
    pub fn reserve_write_ahead_slot(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
        slot: &str,
        value: Option<&[u8; BINDING_BYTES]>,
    ) -> Result<(), JournalError> {
        let r = self.paths_at(task, attempt, gate, Some(slot))?;
        self.reserve_write_ahead_in(&r, value)
    }

    fn reserve_write_ahead_in(
        &self,
        r: &Records,
        value: Option<&[u8; BINDING_BYTES]>,
    ) -> Result<(), JournalError> {
        self.refuse_unless_startable(&inspect(r)?)?;
        // Idempotent: a promise left by an earlier crash is the same promise.
        create_record(&r.promised, &self.root, PROMISED_BODY)?;
        self.reserve_bound_in(r, value)
    }

    /// Record, durably and before the fact, that this gate's action is leaving
    /// now (store9).
    ///
    /// Called after every refusal check and immediately before the IO. On `Ok`
    /// the caller may perform the action; from that moment a reader that was
    /// not there answers `Sent`, which is "possibly performed, settle it by
    /// evidence" — and never "performed".
    ///
    /// store12 fix (a): this refuses a row that carries no write-ahead promise
    /// with [`JournalError::PromiseMissing`]. A departure mark without the
    /// promise is unreadable — nothing distinguishes "no departure" from "a
    /// caller that never marks departures" — so it is not written at all.
    pub fn mark_dispatched(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
    ) -> Result<(), JournalError> {
        let r = self.paths(task, attempt, gate)?;
        self.mark_dispatched_in(&r)
    }

    /// The same for one slot of this gate (store12 fix d).
    pub fn mark_dispatched_slot(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
        slot: &str,
    ) -> Result<(), JournalError> {
        let r = self.paths_at(task, attempt, gate, Some(slot))?;
        self.mark_dispatched_in(&r)
    }

    fn mark_dispatched_in(&self, r: &Records) -> Result<(), JournalError> {
        let before = inspect(r)?;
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
        if !before.promised {
            return Err(JournalError::PromiseMissing);
        }
        if before.dispatched {
            return Err(JournalError::AlreadyDispatched);
        }
        if !create_record(&r.dispatched, &self.root, DISPATCHED_BODY)? {
            return Err(JournalError::AlreadyDispatched);
        }
        self.revalidate()?;
        Ok(())
    }

    /// Whether this gate's action can have left at all (store9).
    ///
    /// Read-only, like [`status`](Self::status), and answered from the same
    /// records: it writes nothing and clears nothing. Damage is damage here
    /// too — an unreadable record is never dressed up as "nothing was sent".
    /// What each answer is worth is on [`Dispatch`] itself.
    pub fn dispatch(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
    ) -> Result<Dispatch, JournalError> {
        self.dispatch_in(&self.paths(task, attempt, gate)?)
    }

    /// The same for one slot of this gate (store12 fix d), so a fresh process
    /// can tell not-sent from sent for one delivery without reading a screen.
    pub fn dispatch_slot(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
        slot: &str,
    ) -> Result<Dispatch, JournalError> {
        self.dispatch_in(&self.paths_at(task, attempt, gate, Some(slot))?)
    }

    fn dispatch_in(&self, r: &Records) -> Result<Dispatch, JournalError> {
        let t = inspect(r)?;
        if let Some(reason) = t.orphaned() {
            return Err(JournalError::Corrupt(reason));
        }
        if t.dispatched {
            return Ok(Dispatch::Sent);
        }
        if !t.reserved {
            // Nothing was ever taken, so nothing was ever performed under it.
            // This is the one `NotSent` that needs no promise: it is a
            // statement about an absent row, not about a caller's discipline.
            return Ok(Dispatch::NotSent);
        }
        // store12 fix (c). A taken row without the promise is `Unknown`,
        // never `NotSent` — and that covers every row reserved through
        // `reserve`, `reserve_slot` or `reserve_bound`, which make no promise.
        if t.promised {
            Ok(Dispatch::NotSent)
        } else {
            Ok(Dispatch::Unknown)
        }
    }

    /// Take one slot of this gate — one delivery of its own (store33).
    pub fn reserve_slot(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
        slot: &str,
        value: Option<&[u8; BINDING_BYTES]>,
    ) -> Result<(), JournalError> {
        let r = self.paths_at(task, attempt, gate, Some(slot))?;
        self.reserve_bound_in(&r, value)
    }

    /// Confirm one slot. Settling one delivery settles no other.
    pub fn complete_slot(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
        slot: &str,
    ) -> Result<(), JournalError> {
        let r = self.paths_at(task, attempt, gate, Some(slot))?;
        self.complete_in(&r)
    }

    /// Adjudicate one slot undeterminable.
    pub fn record_unresolved_slot(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
        slot: &str,
    ) -> Result<(), JournalError> {
        let r = self.paths_at(task, attempt, gate, Some(slot))?;
        self.record_unresolved_in(&r)
    }

    /// How far one slot has got.
    pub fn status_slot(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
        slot: &str,
    ) -> Result<Stage, JournalError> {
        let r = self.paths_at(task, attempt, gate, Some(slot))?;
        self.stage_of(&r)
    }

    /// The binding of one slot.
    pub fn binding_slot(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
        slot: &str,
        value: &[u8; BINDING_BYTES],
    ) -> Result<Binding, JournalError> {
        let r = self.paths_at(task, attempt, gate, Some(slot))?;
        self.binding_in(&r, value)
    }

    /// Every slot of this gate that is still `Pending`, in slot order.
    ///
    /// This is what makes "refuse a blind re-send until the screen is read"
    /// readable by a process that was not there: it is answered from the
    /// directory, never from memory. Damage in any slot of this gate stops the
    /// whole answer — a list that silently omits an unreadable row would be
    /// read as "nothing is open".
    pub fn unsettled_slots(
        &self,
        task: &str,
        attempt: &str,
        gate: &str,
    ) -> Result<Vec<String>, JournalError> {
        identifier(task)?;
        identifier(attempt)?;
        kind(gate)?;
        self.revalidate()?;
        let prefix = format!("{task}{SEPARATOR}{attempt}{SEPARATOR}{gate}{SEPARATOR}");
        let mut slots: Vec<String> = Vec::new();
        for entry in fs::read_dir(&self.root)? {
            let raw = entry?.file_name();
            let name = readable_name(&raw)?;
            let Some(rest) = name.strip_prefix(&prefix) else {
                continue;
            };
            // One row has several records; the reservation names it once.
            let Some(slot) = rest.strip_suffix(".reserved") else {
                continue;
            };
            if identifier(slot).is_err() {
                return Err(JournalError::Corrupt("slot is not a usable key component"));
            }
            slots.push(slot.to_string());
        }
        slots.sort();
        let mut open = Vec::new();
        for slot in slots {
            let r = self.paths_at(task, attempt, gate, Some(&slot))?;
            if self.stage_of(&r)? == Stage::Pending {
                open.push(slot);
            }
        }
        Ok(open)
    }

    /// `status` once the key has been validated and resolved.
    fn stage_of(&self, r: &Records) -> Result<Stage, JournalError> {
        let t = inspect(r)?;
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

#[cfg(test)]
mod store13_name_tests {
    use super::*;
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;

    /// The reviewer's exact input, decided without a filesystem.
    #[test]
    fn a_name_that_is_not_utf8_is_damage_not_a_skip() {
        let raw = OsStr::from_bytes(b"t%a%deliver%sl\xffot.reserved");
        assert_eq!(
            readable_name(raw),
            Err(JournalError::Corrupt(
                "a name in the journal root cannot be read"
            ))
        );
    }

    #[test]
    fn a_name_unrelated_to_any_gate_is_damage_too_when_unreadable() {
        // It cannot be ruled out as another gate's: that would mean reading it.
        assert!(readable_name(OsStr::from_bytes(b"\xfe\xff")).is_err());
    }

    #[test]
    fn a_readable_name_is_returned_unchanged() {
        assert_eq!(
            readable_name(OsStr::new("t%a%deliver%s1.reserved")),
            Ok("t%a%deliver%s1.reserved")
        );
    }
}
