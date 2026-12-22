//! Whether a gate's action can have left this machine — the answer, apart from
//! the store that records it.
//!
//! This type is plain data with no platform in it: three names and nothing
//! else. It lives here, and not in [`crate::attempt_store`], because the store
//! is Unix-only (`0700` modes, `O_EXCL` creation, `fsync` of a file and its
//! parent) while *the question* is not. A module that only needs to read the
//! answer — the journal port and the session client — must not be dragged off
//! Windows by the store's platform.
//!
//! `attempt_store` re-exports this type, so `attempt_store::Dispatch` still
//! names it and no Unix call site changes.

/// Whether this gate's action can have left this machine at all (store9,
/// fixed in store12).
///
/// A separate question from `attempt_store::Stage`, and deliberately not a
/// fifth stage: a stage is what the gate *is*, and every existing reader
/// matches on it exhaustively. Asking this one is additive — a caller that
/// does not ask sees exactly what it saw before.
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
    /// reserved through `Journal::reserve`, `Journal::reserve_slot` or
    /// `Journal::reserve_bound`, or a row from before this record existed.
    /// Possibly sent: never reported as `NotSent`, because the absence of a
    /// record nobody promised to write proves nothing.
    Unknown,
}
