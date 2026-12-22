//! U26b — a confirmation is a **durable row**, not a derived token.
//!
//! The pure half: the five facts the kernel may be given, the canonical form
//! of a member list, and the binding digest over it. No IO lives here — the op
//! reads the journal and hands the kernel one fact
//! (`in/gapd7/U26b-confirmation-record.md`).
//!
//! Why this module exists at all: a pure kernel cannot both mint and verify a
//! credential (U26-1). Nothing here is a credential. The digest below binds a
//! row **the caller cannot write** — only the store reserves one — so a caller
//! recomputing it gains nothing, which is exactly what was wrong with the
//! token this replaces.

#![forbid(unsafe_code)]

use crate::attempt_store::BINDING_BYTES;

/// The one gate. A second topic is a second **slot**, not a second gate
/// (`U26b-confirmation-record.md` line 31).
pub const GATE: &str = "participants";

/// The canonical form's separator. Chosen by the spec (line 33).
const SEPARATOR: char = '\u{1f}';

/// What the **store** found, as the op read it. The kernel has no other input
/// about a confirmation: it cannot look, and it cannot be told by the caller.
///
/// Five facts from the spec's own table (lines 43-53), plus `MembersDiffer`,
/// which the table cannot express — see `out/U26c.md`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Confirmation {
    /// The journal refused, was unreadable, or `unsettled_slots` stopped on
    /// damage. **Never** read as `Absent` and never as `Observed`: an
    /// unreadable record must not read as an empty one.
    #[default]
    NotObserved,
    /// `status_slot` = `Absent`: no row was ever reserved.
    Absent,
    /// `status_slot` = `Completed`: a start already spent this row.
    Consumed,
    /// The row exists and is older than the lifetime it was given.
    Expired,
    /// A row exists for this key and its binding is **not** the digest of the
    /// members in this request — including the `Unbound` row, which the
    /// store's own rule says never matches anything.
    MembersDiffer,
    /// `status_slot` = `Pending` **and** `binding_slot` = `Matches`. The only
    /// fact that can admit a start.
    Observed {
        task: String,
        attempt: String,
        topic: String,
    },
}

/// Why a member list has no canonical form.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MemberFault {
    /// A member id contains the separator the canonical form joins with.
    /// Without this the canonical form is not injective and `["a\u{1f}b"]`
    /// binds the same row as `["a", "b"]` — which is U26-2 again, one
    /// confirmed id standing for two participants.
    SeparatorInMember,
    /// A member id is empty once trimmed: not an id.
    EmptyMember,
    /// Fewer than this many distinct members once de-duplicated. Two copies of
    /// one person is not a deliberation, which counting the request's own list
    /// would let through.
    BelowMinimum,
    /// A member id is not printable ASCII. **NFC is not implementable here**:
    /// normalising requires a Unicode table, which is a dependency Article 17
    /// forbids, and the house rule is that identifiers are never normalised
    /// (`policy.rs:168`). Rather than claim a normalisation that does not
    /// happen, the canonical form accepts only ids that are **already** in
    /// NFC by construction — printable ASCII is. See `out/U26c.md`.
    NotPrintableAscii,
}

/// The canonical member list: NFC (see [`MemberFault::NotPrintableAscii`]),
/// trimmed, de-duplicated and sorted, as the spec's line 33 states.
///
/// Sorting is why `(a, b)` and `(b, a)` are **the same confirmation**: the
/// binding is a statement about *who*, not about the order they were typed
/// in. The call list keeps the caller's own order separately (E08-N).
///
/// # Errors
/// [`MemberFault`], when the list has no canonical form at all.
pub fn canonical_members(chosen: &[String], minimum: usize) -> Result<Vec<String>, MemberFault> {
    let mut canonical: Vec<String> = Vec::with_capacity(chosen.len());
    for raw in chosen {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(MemberFault::EmptyMember);
        }
        if trimmed.contains(SEPARATOR) {
            return Err(MemberFault::SeparatorInMember);
        }
        if !trimmed.chars().all(|c| c.is_ascii_graphic() || c == ' ') {
            return Err(MemberFault::NotPrintableAscii);
        }
        canonical.push(trimmed.to_string());
    }
    canonical.sort();
    canonical.dedup();
    if canonical.len() < minimum {
        return Err(MemberFault::BelowMinimum);
    }
    Ok(canonical)
}

/// The binding value for a canonical member list.
///
/// Not a credential and not a secret: it binds a row only the **store** can
/// reserve. A caller recomputing it gains nothing, which is the difference
/// between this and the token it replaces.
#[must_use]
pub fn binding_digest(canonical: &[String]) -> [u8; BINDING_BYTES] {
    let body = canonical.join(&SEPARATOR.to_string());
    let hex = crate::snapshot::sha256(body.as_bytes());
    let mut out = [0u8; BINDING_BYTES];
    for (byte, pair) in out.iter_mut().zip(hex.as_bytes().chunks_exact(2)) {
        let nibble = |c: u8| match c {
            b'0'..=b'9' => c - b'0',
            _ => c - b'a' + 10,
        };
        *byte = (nibble(pair[0]) << 4) | nibble(pair[1]);
    }
    out
}

/// The slot name for a topic.
///
/// The spec says the slot **is** the topic (line 32). A free-text topic is not
/// a legal slot name: `identifier()` (`attempt_store.rs:313-330`) allows ASCII
/// alphanumerics, `.`, `_` and `-`, at most 64 bytes, no leading dot. So the
/// slot is a stable *name derived from* the topic instead, which is what the
/// spec's intent requires — one slot per topic, the same one every time, for
/// any topic a caller can write.
///
/// This is a name, not a credential: computing it reserves nothing. Only the
/// store reserves a row.
#[must_use]
pub fn slot_for_topic(topic: &str) -> String {
    let hex = crate::snapshot::sha256(topic.as_bytes());
    format!("t-{}", &hex[..40])
}

/// Whether a row reserved at `reserved_ms` has outlived `lifetime_ms`, read
/// at `now_ms`.
///
/// Pure: it is **given** both readings and reads no clock. A reading that went
/// backwards is not treated as elapsed time — the engine does not trust a
/// clock to be monotonic just because it was promised one
/// (`policy.rs:5318`'s rule).
///
/// The op cannot supply `reserved_ms` from the journal today; see `out/U26c.md`.
#[must_use]
pub fn has_expired(reserved_ms: u64, now_ms: u64, lifetime_ms: u64) -> bool {
    now_ms.saturating_sub(reserved_ms) > lifetime_ms
}
