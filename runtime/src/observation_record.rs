//! U25 — **reading** the screen-observation record (amendment 13, re-cut under
//! KernelReview2 U25-1/U25-2/U25-3).
//!
//! The engine reads the record from the store (13.5). It does **not** write
//! one: there is no `record` here, no op and no route arm, because an op that
//! writes lets any caller naming `(task, attempt, kind, slot, binding_digest)`
//! manufacture a "shown" observation for a binding it never read — after which
//! a restart settles that row "delivered, do not resend" and suppresses a real
//! resend. That was U25-1, and the answer is that the write lives in the
//! adapter process alone (`runtime/adapter/observation-record.mjs`).
//!
//! What still holds, and where:
//!
//! - **13.1 positive only.** [`Observation`] has no negative variant.
//!   [`Observation::None`] is the *absence* of a record, which is not evidence
//!   and settles nothing; it is not "observed as not shown".
//! - **13.2 write-once.** Enforced by `O_EXCL` on the writing side. Here it is
//!   visible as [`Observation::Conflict`]: two different facts for one row,
//!   both preserved, neither overwritten. **Ordinary use cannot produce that
//!   state.** A row's binding is itself write-once and nothing in
//!   `attempt_store` removes one, so the writer's digest either matches the
//!   row's binding or the engine refuses the record at read time; two
//!   *different* facts for one live row do not arise through this API at all.
//!   A conflict is reachable only from a record this API did not write — a
//!   stale or partially restored store under a reused row name — which is
//!   exactly what the cases construct, by placing the file directly
//!   (`tests/observation_record.rs::c05`, `c15`, `c17`). It would become
//!   reachable through the API if a binding could be removed or rebound, or if
//!   the read-time check in [`ObservationRecord::read_checked`] were dropped.
//! - **13.3 nothing from the screen.** The format has no field for it. The
//!   body is a header plus the binding digest in hex, and
//!   `runtime/fixtures/observation-record-vectors.json` owns that format — the
//!   cases on both sides read that file, so writer and reader cannot drift.
//! - **13.4 no authority.** Nothing here settles, opens a gate or returns a
//!   verdict. **A conflict settles nothing** (U25-3):
//!   [`Observation::is_settling_evidence`] is true for `Shown` alone, so a row
//!   with contradictory evidence stays exactly as the journal has it.
//! - **13.5** this module is that reader; a caller never states an
//!   observation. The rule that makes it so is no longer an allow-list of
//!   field names: there is no request and no op, so there is nothing to state
//!   an observation *in*. On the writing side the rule is the closed
//!   destructured parameter list of `recordShown`, which a case pins.
//! - **13.6** is a boundary the engine cannot verify. It is asserted by the
//!   writing module's note, not by anything here, and it reduces to: who may
//!   write is who can load that module and write the store directory.
//! - **13.7** no name joins any route — there is no op at all now.
//!
//! Unix-only, inheriting `attempt_store`'s gate for the same reasons (`0700`
//! modes, `O_EXCL`, `fsync`). It does not widen it.

#![cfg(unix)]
#![forbid(unsafe_code)]

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::attempt_store::{Binding, Journal, JournalError, BINDING_BYTES};

/// The record's own body header. A namespace of its own, deliberately not one
/// of the journal's record bodies (`attempt_store.rs:236-248`): 13.4's "not a
/// journal kind" is kept by construction, and a reader can tell the two apart
/// by the first line alone. The same string is in
/// `runtime/fixtures/observation-record-vectors.json`, which both sides' cases
/// read, so the writer cannot drift from this reader.
pub const OBSERVED_HEAD: &[u8] = b"aigentry-observation-v1 shown\n";

/// The record's filename suffix, a sibling of the journal's `.reserved`,
/// `.completed`, `.unresolved`, `.binding`, `.writeahead` and `.dispatched`.
/// `unsettled_slots` lists rows by `.reserved` alone, so a file of this unit
/// is invisible to it and changes no store answer.
pub const OBSERVED_SUFFIX: &str = ".observed";

/// Where a second, differing observation is preserved. 13.2 says a conflict is
/// *preserved*, not resolved and not dropped, so the loser gets a file of its
/// own and both facts remain readable.
///
/// A file with this suffix does not arise from ordinary use — see the module
/// note on 13.2. Exactly two facts per row can be preserved: with both names
/// taken, the writer refuses a third differing fact by its own name rather
/// than dropping it (KernelReview4 U25-4). [`ObservationRecord::read`] looks
/// for this file **before** concluding [`Observation::None`], so a conflict
/// whose `.observed` is missing still reads as a conflict and never as "no
/// record" (U25-5).
pub const CONFLICT_SUFFIX: &str = ".observed-conflict";

/// Mirrors the store's private key separator (`attempt_store.rs:269`) so the
/// record is read from beside the row it belongs to.
pub const SEPARATOR: char = '%';

/// What the store knows about one row's observation.
///
/// There is deliberately **no negative variant** (13.1). `None` is the absence
/// of a record, which is not evidence of anything and settles nothing; it is
/// not "observed as not shown".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Observation {
    /// The marker fixed in phase 1 was shown, under this binding digest.
    Shown { binding_digest: [u8; BINDING_BYTES] },
    /// Nothing was recorded. Not a negative observation — just no record.
    None,
    /// Two different digests were recorded for one row; both are on disk and
    /// neither was overwritten. **This settles nothing** (U25-3).
    Conflict,
}

impl Observation {
    /// Whether this answer may be used as settling evidence by the engine.
    ///
    /// True for [`Observation::Shown`] alone. A conflict settles nothing: the
    /// row stays exactly as the journal has it, and the caller's answer names
    /// the conflict instead of a digest. An absence settles nothing either
    /// (13.1). The decision is still the engine's — this is a fact about the
    /// evidence, not a verdict (13.4).
    pub fn is_settling_evidence(&self) -> bool {
        matches!(self, Observation::Shown { .. })
    }

    /// The name of this answer, for an engine that must say *why* it did not
    /// settle without inventing a second vocabulary.
    pub fn name(&self) -> &'static str {
        match self {
            Observation::Shown { .. } => "shown",
            Observation::None => "none",
            Observation::Conflict => "conflict",
        }
    }
}

/// Why a record could not be read, or could not be trusted once read.
///
/// `Clone` but not `Copy`, because [`JournalError`] is not: a store refusal is
/// carried through as it was given, never flattened into a message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ObsError {
    /// The row carries no binding, so there is nothing an observation could
    /// belong to.
    SlotUnknown,
    /// The recorded digest is not the one phase 1 bound to this row, so the
    /// record belongs to some other reservation (amendment 9). A stale or
    /// forged file reaches the engine as this, never as evidence.
    BindingMismatch,
    /// The journal root was not an absolute path.
    RootNotAbsolute,
    /// The store refused, or the record on disk is not this unit's.
    Journal(JournalError),
    Corrupt(&'static str),
    Io(io::ErrorKind),
}

impl ObsError {
    /// The namespaced name. **Provisional**, and this is the one place each is
    /// written. None of these is a wire error: this unit has no op (U25-1).
    pub fn name(&self) -> &'static str {
        match self {
            ObsError::SlotUnknown => "observation/slot_unknown",
            ObsError::BindingMismatch => "observation/binding_mismatch",
            ObsError::RootNotAbsolute => "observation/root_not_absolute",
            ObsError::Journal(_) => "observation/store_refused",
            ObsError::Corrupt(_) => "observation/record_corrupt",
            ObsError::Io(_) => "observation/io_failed",
        }
    }
}

impl From<io::Error> for ObsError {
    fn from(error: io::Error) -> Self {
        ObsError::Io(error.kind())
    }
}

impl From<JournalError> for ObsError {
    fn from(error: JournalError) -> Self {
        ObsError::Journal(error)
    }
}

/// The two digests of a row whose observation is in conflict: the incumbent
/// first, then the one that was preserved beside it.
pub type ConflictingPair = ([u8; BINDING_BYTES], [u8; BINDING_BYTES]);

/// The reader over one journal root (13.5).
///
/// Holding the [`Journal`] is the point: a record is checked against the row's
/// own binding at **read** time, so a file filed against a different
/// reservation can never be read back as evidence (amendment 9). There is no
/// write method here at all.
pub struct ObservationRecord {
    root: PathBuf,
    journal: Journal,
}

fn hex(digest: &[u8; BINDING_BYTES]) -> String {
    let mut out = String::with_capacity(BINDING_BYTES * 2);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn unhex(text: &str) -> Option<[u8; BINDING_BYTES]> {
    if text.len() != BINDING_BYTES * 2 {
        return None;
    }
    let mut out = [0u8; BINDING_BYTES];
    for (i, slot) in out.iter_mut().enumerate() {
        *slot = u8::from_str_radix(text.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some(out)
}

/// The one body shape this unit reads: the header, then the binding digest in
/// hex, then a newline. **Nothing from the screen** (13.3) — there is no third
/// field to put it in. Public so the cases can check the shared vector file
/// against the reader rather than against a second copy of the rule.
pub fn observed_body(digest: &[u8; BINDING_BYTES]) -> Vec<u8> {
    let mut body = Vec::with_capacity(OBSERVED_HEAD.len() + BINDING_BYTES * 2 + 1);
    body.extend_from_slice(OBSERVED_HEAD);
    body.extend_from_slice(hex(digest).as_bytes());
    body.push(b'\n');
    body
}

/// Read one record's digest back. A file that is not this unit's, or whose
/// digest is not the right shape, is `Corrupt` — never guessed at.
fn read_body(path: &Path) -> Result<Option<[u8; BINDING_BYTES]>, ObsError> {
    let body = match fs::read(path) {
        Ok(body) => body,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    // The body has one exact shape. A record whose last byte never reached
    // the disk is **not** a complete record: without this length check a
    // truncation that lost only the trailing newline reads as a whole fact,
    // which is the one thing "either no file or a complete one" forbids.
    // `attempt_store::read_binding` checks its own length for the same reason.
    if body.len() != OBSERVED_HEAD.len() + BINDING_BYTES * 2 + 1 {
        return Err(ObsError::Corrupt("record is not the expected length"));
    }
    let Some(rest) = body.strip_prefix(OBSERVED_HEAD) else {
        return Err(ObsError::Corrupt("not an observation record"));
    };
    let Some(text) = rest.strip_suffix(b"\n") else {
        return Err(ObsError::Corrupt("record does not end in a newline"));
    };
    let text = std::str::from_utf8(text).map_err(|_| ObsError::Corrupt("digest is not text"))?;
    unhex(text)
        .map(Some)
        .ok_or(ObsError::Corrupt("digest is not 32 hex bytes"))
}

impl ObservationRecord {
    /// Open an existing journal root. The root is the caller's to provide and
    /// this creates nothing, exactly as [`Journal::open`] does not.
    ///
    /// # Errors
    /// A relative root, or anything the journal itself refuses.
    pub fn open(root: &Path) -> Result<ObservationRecord, ObsError> {
        if !root.is_absolute() {
            return Err(ObsError::RootNotAbsolute);
        }
        let journal = Journal::open(root)?;
        Ok(ObservationRecord {
            root: root.to_path_buf(),
            journal,
        })
    }

    /// The journal this record is filed beside, so a caller needs only one
    /// handle. Read-only: this unit settles nothing (13.4).
    pub fn journal(&self) -> &Journal {
        &self.journal
    }

    fn stem(&self, task: &str, attempt: &str, kind: &str, slot: &str) -> String {
        format!("{task}{SEPARATOR}{attempt}{SEPARATOR}{kind}{SEPARATOR}{slot}")
    }

    /// Where this row's record would be. Public because the *writer* is
    /// another process and the cases must be able to name the same file from
    /// both sides.
    pub fn observed_path(&self, task: &str, attempt: &str, kind: &str, slot: &str) -> PathBuf {
        self.root.join(format!(
            "{}{OBSERVED_SUFFIX}",
            self.stem(task, attempt, kind, slot)
        ))
    }

    /// Where a preserved conflict would be.
    pub fn conflict_path(&self, task: &str, attempt: &str, kind: &str, slot: &str) -> PathBuf {
        self.root.join(format!(
            "{}{CONFLICT_SUFFIX}",
            self.stem(task, attempt, kind, slot)
        ))
    }

    /// What was observed for this row, read from the disk by whoever asks —
    /// including a process that was not there when the read happened (13.5).
    ///
    /// [`Observation::None`] means no record, which settles nothing. A row
    /// with a preserved conflict answers [`Observation::Conflict`] and never a
    /// digest: two different facts are not a fact, and a conflict settles
    /// nothing (U25-3).
    ///
    /// This answers a question. It returns no verdict, no `settled` and no
    /// authority — the settle decision stays the engine's (13.4), and nothing
    /// in this module sends, resends or skips.
    ///
    /// # Errors
    /// A damaged record, or an unreadable root.
    pub fn read(
        &self,
        task: &str,
        attempt: &str,
        kind: &str,
        slot: &str,
    ) -> Result<Observation, ObsError> {
        // The conflict file is looked for **first**. If it is there, the answer
        // is `Conflict` whether or not the winner's file is: a conflict with a
        // missing `.observed` beside it (a store restored file by file, say)
        // would otherwise read as `None` — a *conflict* reported as "nothing
        // was ever recorded", which is the one reading 13.1 forbids
        // (KernelReview4 U25-5).
        if read_body(&self.conflict_path(task, attempt, kind, slot))?.is_some() {
            return Ok(Observation::Conflict);
        }
        let path = self.observed_path(task, attempt, kind, slot);
        let Some(digest) = read_body(&path)? else {
            return Ok(Observation::None);
        };
        Ok(Observation::Shown {
            binding_digest: digest,
        })
    }

    /// [`ObservationRecord::read`], with the recorded digest checked against
    /// the row's own binding. **This is the engine's read site.**
    ///
    /// The write happens in another process (13.6), so the only check the
    /// engine can make is this one, and it makes it on every read: a record
    /// whose digest is not this row's binding is
    /// [`ObsError::BindingMismatch`], never evidence. A row the store knows
    /// nothing about is [`ObsError::SlotUnknown`] even when a file exists, so
    /// a record filed beside no reservation cannot be read back as a fact.
    ///
    /// # Errors
    /// Everything [`ObservationRecord::read`] refuses, plus the two above.
    pub fn read_checked(
        &self,
        task: &str,
        attempt: &str,
        kind: &str,
        slot: &str,
    ) -> Result<Observation, ObsError> {
        let observation = self.read(task, attempt, kind, slot)?;
        let Observation::Shown { binding_digest } = observation else {
            // Nothing to check against a binding: neither answer is evidence.
            return Ok(observation);
        };
        match self
            .journal
            .binding_slot(task, attempt, kind, slot, &binding_digest)?
        {
            Binding::Unbound => Err(ObsError::SlotUnknown),
            Binding::Differs => Err(ObsError::BindingMismatch),
            Binding::Matches => Ok(observation),
        }
    }

    /// Both recorded digests of a row whose observation is in conflict, first
    /// then second — 13.2 says a conflict is *preserved*, so both have to be
    /// readable, not merely counted.
    ///
    /// # Errors
    /// A damaged record.
    pub fn conflicting(
        &self,
        task: &str,
        attempt: &str,
        kind: &str,
        slot: &str,
    ) -> Result<Option<ConflictingPair>, ObsError> {
        let first = read_body(&self.observed_path(task, attempt, kind, slot))?;
        let second = read_body(&self.conflict_path(task, attempt, kind, slot))?;
        Ok(match (first, second) {
            (Some(first), Some(second)) => Some((first, second)),
            _ => None,
        })
    }
}
