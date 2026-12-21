//! U1 — the capture-store declaration kernel (E2E02 step 4).
//!
//! What it decides: whether the capture store the caller **states** it observed
//! at a root can be declared complete, is only partly accounted for, cannot be
//! spoken about at all, or is not a store.
//!
//! What it does not do (`F.md:123`, and the unit spec's "Does not do"): no
//! filesystem walk, no module resolution, no `import`, no network, no cwd read,
//! and **no creation or initialisation of anything**. Every fact arrives in
//! `Request`; a root that is not there stays not there.
//!
//! Strict reading, after `downgrade_plan.rs`:
//!
//! * **A fact nobody looked up is never a fact that came back empty.** The
//!   store and the candidate list are [`Observed`], so "not looked" is its own
//!   answer (`invalid_invocation`) and never "empty".
//! * **A count nobody read is not a zero and not completeness.** An unread
//!   declared count makes the answer `partial` with a named blocker, never
//!   `complete`.
//! * **Nothing is coerced and no rejected value is echoed.** A root that is not
//!   absolute is refused by name; the path itself is not rendered back.
//! * **Two candidate versions are diagnosed, never picked between**
//!   (`F.md:121`).

#![forbid(unsafe_code)]

use std::path::Path;

// The three-state fact of `downgrade_plan`, reused rather than restated: one
// definition of "nobody looked" in the engine, not two.
pub use crate::downgrade_plan::Observed;

/// Every refusal this unit can answer with, as one closed vocabulary
/// (`03-sources.md:23`). Each renders to `capture_inventory/<name>` and carries
/// no caller value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    RootNotAbsolute,
    RootUnreadable,
    InvalidInvocation,
    ModuleUnavailable,
    AmbiguousInstall,
    InventoryFailed,
    LimitMustBeInteger,
}

impl Refusal {
    pub fn as_str(self) -> &'static str {
        match self {
            Refusal::RootNotAbsolute => "capture_inventory/root_not_absolute",
            Refusal::RootUnreadable => "capture_inventory/root_unreadable",
            Refusal::InvalidInvocation => "capture_inventory/invalid_invocation",
            Refusal::ModuleUnavailable => "capture_inventory/module_unavailable",
            Refusal::AmbiguousInstall => "capture_inventory/ambiguous_install",
            Refusal::InventoryFailed => "capture_inventory/inventory_failed",
            Refusal::LimitMustBeInteger => "capture_inventory/limit_must_be_integer",
        }
    }
}

/// What the caller says it saw of the store **at the root itself**.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreFacts {
    /// "The root path exists and is a readable directory, as observed by the
    /// caller" — controller decision 2. `false` is `root_unreadable`, and it is
    /// deliberately a different answer from a readable but empty directory.
    pub present: bool,
    /// How many entries were actually counted. `NotObserved` is not a zero.
    pub entries_seen: Observed<u64>,
    /// The layout number the store declares. Only `1` is this build's store.
    pub schema_version: Observed<u64>,
    /// How many entries the store itself declares it holds (controller decision
    /// 3). `Absent` = the store declares none; `NotObserved` = nobody read it,
    /// and that is never completeness.
    pub entries_declared: Observed<u64>,
}

/// One installed candidate the caller reports. `path` and `version` are the
/// caller's own strings; neither is parsed, compared for ordering, or echoed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub path: String,
    pub version: String,
    pub has_run_inventory: bool,
}

/// One call. `root` is text, not a resolved path: it is judged, never touched.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub root: String,
    pub package_root: Option<String>,
    pub limit: Option<u64>,
    pub store: Observed<StoreFacts>,
    pub candidates: Observed<Vec<Candidate>>,
    /// The caller reporting that its own inventory lookup **threw** (F07-X).
    /// `Absent` = it ran and did not throw; `NotObserved` = nobody ran it.
    /// Provisional name, defined only here.
    pub inventory_error: Observed<()>,
}

/// The four answers a looked-at store can get.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    /// Declared and fully accounted for: exit 0. The only success.
    Complete,
    /// Looked at, well-formed, but not fully accounted for: exit 3.
    Partial,
    /// Present and well-formed, yet nothing was counted at it: exit 3. Not a
    /// store defect and not a success — an unlooked store.
    Unusable,
    /// Present, but what is there is not this build's store: exit 3.
    InvalidStore,
}

impl State {
    pub fn as_str(self) -> &'static str {
        match self {
            State::Complete => "complete",
            State::Partial => "partial",
            State::Unusable => "unusable",
            State::InvalidStore => "invalid_store",
        }
    }

    /// Only a complete declaration exits 0 (`F.md:119`: 0/3/2).
    pub fn exit(self) -> u8 {
        match self {
            State::Complete => 0,
            _ => 3,
        }
    }
}

/// Why an answer is not `complete`. Each is a fixed name; none carries a path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Blocker {
    SchemaVersionNotObserved,
    SchemaVersionNotThisBuild,
    EntriesSeenNotObserved,
    EntriesDeclaredNotObserved,
    EntriesSeenBelowDeclared,
    EntriesSeenAboveDeclared,
    LimitReached,
}

impl Blocker {
    pub fn as_str(self) -> &'static str {
        match self {
            Blocker::SchemaVersionNotObserved => "schema_version_not_observed",
            Blocker::SchemaVersionNotThisBuild => "schema_version_not_this_build",
            Blocker::EntriesSeenNotObserved => "entries_seen_not_observed",
            Blocker::EntriesDeclaredNotObserved => "entries_declared_not_observed",
            Blocker::EntriesSeenBelowDeclared => "entries_seen_below_declared",
            Blocker::EntriesSeenAboveDeclared => "entries_seen_above_declared",
            Blocker::LimitReached => "limit_reached",
        }
    }
}

/// One terminal answer. `entries` is rendered only when something was counted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Answer {
    pub state: State,
    pub complete: bool,
    pub entries: Option<u64>,
    pub blockers: Vec<Blocker>,
}

/// The layout number this build's capture store declares.
const STORE_SCHEMA_VERSION: u64 = 1;

/// The absolute-path rule, applied to the caller's text with the engine's own
/// native rule and **no filesystem access** (controller decision 1: the private
/// `roots::validate_root` takes a probe and belongs to another owner).
fn is_absolute(text: &str) -> bool {
    Path::new(text).is_absolute()
}

/// Judge one request. Pure: same request, same answer, no state kept between
/// calls (case 12 — there is nowhere for state to live).
///
/// # Errors
/// Any of [`Refusal`]; each is exit 2 at the boundary.
pub fn decide(req: &Request) -> Result<Answer, Refusal> {
    // 1. The invocation itself, before any observation is read. A root that is
    //    not absolute is refused without the path being echoed back.
    if !is_absolute(&req.root) {
        return Err(Refusal::RootNotAbsolute);
    }
    // `--package-root` is optional and, when given, absolute too
    // (`03-sources.md:23`); the same rule, so the same name.
    if let Some(package_root) = &req.package_root {
        if !is_absolute(package_root) {
            return Err(Refusal::RootNotAbsolute);
        }
    }

    // 2. What was observed of the root itself.
    let store = match &req.store {
        Observed::NotObserved | Observed::Absent => return Err(Refusal::InvalidInvocation),
        Observed::Present(facts) => facts,
    };
    if !store.present {
        // The root is not a readable directory. Reported, never created
        // (`F.md:123`) — this kernel has no way to create one.
        return Err(Refusal::RootUnreadable);
    }
    // 3. A lookup that threw is its own failure, and a lookup nobody ran is not
    //    a lookup that came back clean (F07-X).
    match req.inventory_error {
        Observed::Present(()) => return Err(Refusal::InventoryFailed),
        Observed::NotObserved => return Err(Refusal::InvalidInvocation),
        Observed::Absent => {}
    }

    // 4. The trusted installation. A store verdict is only reachable once
    //    something could actually have been asked.
    let candidates = match &req.candidates {
        Observed::NotObserved => return Err(Refusal::InvalidInvocation),
        Observed::Absent => &[][..],
        Observed::Present(list) => list.as_slice(),
    };
    // Ambiguity is diagnosed *before* capability: with two versions in play
    // there is no single candidate whose `run_inventory` could be the one
    // asked about, and picking either is exactly what `F.md:121` forbids.
    let mut versions: Vec<&str> = candidates.iter().map(|c| c.version.as_str()).collect();
    versions.sort_unstable();
    versions.dedup();
    if versions.len() > 1 {
        return Err(Refusal::AmbiguousInstall);
    }
    if !candidates.iter().any(|c| c.has_run_inventory) {
        // No candidate can be asked at all. Not a store verdict: the store was
        // never consulted, so this must not collapse into `invalid_store`.
        return Err(Refusal::ModuleUnavailable);
    }

    Ok(classify(store, req.limit))
}

/// The store verdict, once the invocation and the installation are settled.
fn classify(store: &StoreFacts, limit: Option<u64>) -> Answer {
    let mut blockers = Vec::new();

    // A declaration that is not this build's layout — or that nobody read — is
    // not a store this engine can speak for. Neither is a success.
    match store.schema_version {
        Observed::NotObserved => {
            blockers.push(Blocker::SchemaVersionNotObserved);
            return uncounted(State::InvalidStore, blockers);
        }
        // Present, readable, and declaring nothing: the empty directory of case
        // 5. No data file is written to turn it into a store.
        Observed::Absent => {
            blockers.push(Blocker::SchemaVersionNotThisBuild);
            return uncounted(State::InvalidStore, blockers);
        }
        Observed::Present(version) if version != STORE_SCHEMA_VERSION => {
            blockers.push(Blocker::SchemaVersionNotThisBuild);
            return uncounted(State::InvalidStore, blockers);
        }
        Observed::Present(_) => {}
    }

    // Nothing was counted at a well-formed store: nothing can be claimed about
    // its contents, which is not the same as there being nothing in it.
    let Some(seen) = store.entries_seen.present().copied() else {
        blockers.push(Blocker::EntriesSeenNotObserved);
        return uncounted(State::Unusable, blockers);
    };

    let entries = match limit {
        Some(cap) if seen > cap => {
            blockers.push(Blocker::LimitReached);
            cap
        }
        _ => seen,
    };

    // An unread declared count never reads as completeness (decision 3).
    let state = match store.entries_declared {
        // "The store declares none" and "nobody read it" are both an absence of
        // the number completeness would have to be measured against.
        Observed::NotObserved | Observed::Absent => {
            blockers.push(Blocker::EntriesDeclaredNotObserved);
            State::Partial
        }
        Observed::Present(declared) if seen < declared => {
            blockers.push(Blocker::EntriesSeenBelowDeclared);
            State::Partial
        }
        Observed::Present(declared) if seen > declared => {
            // The store contradicts itself: not partly read, wrong.
            blockers.push(Blocker::EntriesSeenAboveDeclared);
            State::InvalidStore
        }
        Observed::Present(_) if blockers.contains(&Blocker::LimitReached) => {
            // Everything declared was seen, but the answer is truncated, so it
            // is not a complete declaration of what is there.
            State::Partial
        }
        Observed::Present(_) => State::Complete,
    };

    Answer {
        state,
        complete: state == State::Complete,
        entries: Some(entries),
        blockers,
    }
}

/// A verdict reached before anything was counted: no `entries` is rendered,
/// because rendering `0` there would be the absence-as-zero this unit refuses.
fn uncounted(state: State, blockers: Vec<Blocker>) -> Answer {
    Answer {
        state,
        complete: false,
        entries: None,
        blockers,
    }
}
