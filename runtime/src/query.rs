//! E02 — reading a knowledge store: one consistent view, or none.
//!
//! A pure decision kernel. It opens nothing, reads no path and writes nothing:
//! an adapter hands it the snapshot it says it observed, exactly as
//! [`crate::records`] and [`crate::integrity`] are handed theirs. It performs
//! no update, no key generation, no synchronisation and no install — it has no
//! IO at all, which is the whole of its claim to doing none of those things.
//!
//! **An empty list is a claim about a store.** "You have nothing here" may only
//! be said by a reader that actually looked, under a scope somebody actually
//! stated, at one version of the data. So the three absences are distinct,
//! named, and none of them is an empty result:
//!
//! * nobody supplied a snapshot → [`Unconfirmed::SnapshotNotObserved`];
//! * nobody stated a scope → [`Unconfirmed::ScopeNotStated`] — a scope that was
//!   never stated is not "everything", and widening it would hand a caller
//!   entries it never asked to see;
//! * the version moved under the read → [`Unconfirmed::GenerationChangedDuringRead`],
//!   never a merge of the two versions;
//! * the read was cancelled → the entries gathered so far come back
//!   [`Completeness::Partial`], and a partial list is never a complete one.
//!
//! Scopes do not satisfy one another: `user` and `app:dustcraw` are separate,
//! and an entry of one is never answered under the other. An empty list under
//! a scope that *was* stated is a legitimate answer and says so.

#![forbid(unsafe_code)]

use std::collections::BTreeSet;

/// The largest number of entries one answer may carry. A `limit` above it is
/// clamped to it; `limit: 0` means zero entries and is not "no limit".
pub const MAX_LIMIT: u64 = 1_000;

/// Who an entry belongs to. Never a wildcard: there is no "every scope" value,
/// because a reader that wants two scopes states two.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum Scope {
    /// The default personal scope.
    User,
    /// A named application's own scope, e.g. `app:dustcraw`.
    App(String),
}

impl Scope {
    /// The wire word for this scope.
    #[must_use]
    pub fn word(&self) -> String {
        match self {
            Scope::User => "user".to_string(),
            Scope::App(name) => format!("app:{name}"),
        }
    }
}

/// The label alphabet for an application scope name: ASCII letters, digits,
/// hyphen and underscore, 1 to 64 bytes. `*`, `all` and the empty string are
/// not scopes and cannot be made into one.
#[must_use]
pub fn is_app_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// Parse a scope word. `None` is a refusal, never a widening.
#[must_use]
pub fn scope_of(word: &str) -> Option<Scope> {
    match word {
        "user" => Some(Scope::User),
        other => other
            .strip_prefix("app:")
            .filter(|name| is_app_name(name))
            .map(|name| Scope::App(name.to_string())),
    }
}

/// One stored entry, as the adapter read it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub id: String,
    pub category: String,
    pub source: String,
    pub scope: Scope,
    /// When it was recorded, in whatever whole-number clock the adapter uses.
    pub recorded_at: u64,
    pub tags: Vec<String>,
    /// The version of the store this entry was read from.
    pub generation: u64,
}

/// What the caller asked for. Every field is optional except the scopes: a
/// filter nobody narrowed is a wide read, but a read with no scope is not a
/// read at all.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Filter {
    pub category: Option<String>,
    pub source: Option<String>,
    /// Entries recorded at or after this instant.
    pub since: Option<u64>,
    /// Every tag named must be present on the entry.
    pub tags: Vec<String>,
    pub scopes: Vec<Scope>,
}

/// One consistent view of the store, as the adapter observed it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    /// The version the adapter says every entry below came from.
    pub generation: u64,
    pub entries: Vec<Entry>,
    /// True when the reader stopped before the end of the store.
    pub cancelled: bool,
}

/// Whether the answer covers the whole of what the filter selects.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Completeness {
    /// Everything the filter selects, from one version.
    Complete,
    /// The read stopped early, or a limit cut it: what is here is not all
    /// there is, and must never be stored as if it were.
    Partial,
}

/// Why no entries can be answered for. None of these is an empty list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unconfirmed {
    /// Entries from two versions were seen, so there is no one view to answer
    /// from. The two are never merged.
    GenerationChangedDuringRead,
    /// Nobody supplied a snapshot: nothing was looked at.
    SnapshotNotObserved,
    /// No scope was stated. A scope nobody stated is not every scope.
    ScopeNotStated,
    /// The read was cancelled before anything could be gathered.
    CancelledMidRead,
}

impl Unconfirmed {
    /// The wire word, named once.
    #[must_use]
    pub fn word(self) -> &'static str {
        match self {
            Unconfirmed::GenerationChangedDuringRead => "generation_changed_during_read",
            Unconfirmed::SnapshotNotObserved => "snapshot_not_observed",
            Unconfirmed::ScopeNotStated => "scope_not_stated",
            Unconfirmed::CancelledMidRead => "cancelled_mid_read",
        }
    }
}

/// The kernel's answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Answer {
    Entries {
        entries: Vec<Entry>,
        /// The scopes that were in force, in stated order. Never empty.
        scope_applied: Vec<Scope>,
        /// The one version every entry came from.
        generation: u64,
        completeness: Completeness,
    },
    Unconfirmed {
        reason: Unconfirmed,
    },
}

/// Whether one entry satisfies the filter. Scope is matched by equality: a
/// `user` filter never answers with an `app:` entry, and the reverse.
#[must_use]
pub fn matches(entry: &Entry, filter: &Filter) -> bool {
    if !filter.scopes.contains(&entry.scope) {
        return false;
    }
    if filter
        .category
        .as_deref()
        .is_some_and(|c| c != entry.category)
    {
        return false;
    }
    if filter.source.as_deref().is_some_and(|s| s != entry.source) {
        return false;
    }
    if filter.since.is_some_and(|t| entry.recorded_at < t) {
        return false;
    }
    filter.tags.iter().all(|want| entry.tags.contains(want))
}

/// Decide one read.
///
/// The order is the order of the facts: a snapshot nobody supplied cannot be
/// scoped, a scope nobody stated cannot be filtered, and entries from two
/// versions cannot be answered from at all. Only then is anything selected.
///
/// `limit` caps how many entries the answer carries. `None` means the kernel's
/// own maximum; `Some(0)` means zero entries — stated here so that a caller
/// never has to guess, and pinned by a case, because the sibling event query
/// fixes the opposite convention and two ops must not silently disagree.
#[must_use]
pub fn answer(snapshot: Option<&Snapshot>, filter: &Filter, limit: Option<u64>) -> Answer {
    let Some(snapshot) = snapshot else {
        return Answer::Unconfirmed {
            reason: Unconfirmed::SnapshotNotObserved,
        };
    };
    if filter.scopes.is_empty() {
        return Answer::Unconfirmed {
            reason: Unconfirmed::ScopeNotStated,
        };
    }
    // One version or none: a reader that saw two has no single view to answer
    // from, and the two lists are never spliced into one.
    let seen: BTreeSet<u64> = snapshot
        .entries
        .iter()
        .map(|e| e.generation)
        .chain(std::iter::once(snapshot.generation))
        .collect();
    if seen.len() > 1 {
        return Answer::Unconfirmed {
            reason: Unconfirmed::GenerationChangedDuringRead,
        };
    }
    if snapshot.cancelled && snapshot.entries.is_empty() {
        return Answer::Unconfirmed {
            reason: Unconfirmed::CancelledMidRead,
        };
    }

    let cap = limit.unwrap_or(MAX_LIMIT).min(MAX_LIMIT);
    let selected: Vec<Entry> = snapshot
        .entries
        .iter()
        .filter(|e| matches(e, filter))
        .cloned()
        .collect();
    let cut = selected.len() as u64 > cap;
    let entries: Vec<Entry> = selected.into_iter().take(cap as usize).collect();

    Answer::Entries {
        entries,
        scope_applied: filter.scopes.clone(),
        generation: snapshot.generation,
        completeness: if snapshot.cancelled || cut {
            Completeness::Partial
        } else {
            Completeness::Complete
        },
    }
}
