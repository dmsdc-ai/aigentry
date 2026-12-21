//! legacy.rs — tester reference adapter (task 1384 / r75c3-1).
//!
//! NOT part of the proposed domain library. This module is a transcription of
//! what the node characterization harnesses MEASURED against the staged,
//! unmodified sources, so the Rust tests compare the domain layer against an
//! observation rather than against prose.
//!
//! Evidence: ch/ch-handoff.log, ch/ch-registry.log (both reproducible offline).
//! Any edit here must be backed by a re-run of those harnesses.

pub const MEASURED_FROM: &str =
    "@dmsdc-ai/aigentry-telepty@0.11.4 src/routes/coordination.js (in-process express double)";

/// Every status the legacy record can hold. ch-handoff.log matrix rows.
pub const STATUSES: [&str; 5] = ["pending", "claimed", "executing", "completed", "failed"];

/// Every status string the matrix POSTed as a PATCH target, including two that
/// the legacy server has no concept of. ch-handoff.log matrix columns.
pub const PATCH_TARGETS: [&str; 7] = [
    "pending",
    "claimed",
    "executing",
    "completed",
    "failed",
    "in_progress",
    "cancelled",
];

/// Measured D05-CH-7: transitions that actually changed the stored status.
pub const ACCEPTED: [(&str, &[&str]); 5] = [
    ("pending", &["claimed"]),
    ("claimed", &["executing", "failed"]),
    ("executing", &["completed", "failed"]),
    ("completed", &[]),
    ("failed", &[]),
];

/// Measured HTTP status for `PATCH /api/handoff/:id {status: to}` on a record
/// currently in `from`. 200 = accepted, 400 = `Invalid transition`.
pub fn http_for(from: &str, to: &str) -> u16 {
    for (src, allowed) in ACCEPTED.iter() {
        if *src == from {
            return if allowed.contains(&to) { 200 } else { 400 };
        }
    }
    panic!("legacy reference has no row for status {from:?}");
}

// --- measured error codes (ch-handoff.log D05-CH-*, D05-B-*) ----------------
pub const HTTP_CREATED: u16 = 201;
pub const HTTP_OK: u16 = 200;
pub const HTTP_BAD_REQUEST: u16 = 400;
pub const HTTP_NOT_FOUND: u16 = 404;
pub const HTTP_CONFLICT: u16 = 409;

/// D05-OWN-1/2/3: PATCH may drive pending -> claimed -> executing with no
/// `agent_session_id` anywhere, and `claimed_by` stays null throughout.
pub const PATCH_CONFERS_OWNERSHIP: bool = false;
/// D05-R-1/2: a replayed identical message appends a second progress entry.
pub const MESSAGE_REPLAY_IS_DEDUPLICATED: bool = false;

// --- measured registry / packaging facts (ch-registry.log) ------------------
pub const INSTALLED_TELEPTY_VERSION: &str = "0.11.4";
pub const HUB_RANGE_TEXT: &str = "^0.8.5";
pub const ORC_MIN_TEXT: &str = ">=0.11.1";
/// D01-CH-8 / D01-CH-9 / D01-CH-10.
pub const HUB_RANGE_SATISFIED: bool = false;
pub const ORC_MIN_SATISFIED: bool = true;
pub const VERSION_VERDICTS_CONFLICT: bool = true;

pub const HUB_COMPONENT_COUNT: usize = 7;
pub const HUB_VERB_COUNT: usize = 6;
pub const PTY_BIN_COUNT: usize = 4;
pub const PTY_DIRECT_DEP_COUNT: usize = 8;

/// D01-CH-11: what ORC `bin/init/cli.mjs` checks for.
pub const ORC_REQUIRED_VERBS: [&str; 3] = [
    "allow-create-v1",
    "inject-bound-v1",
    "viewer_detach=nondeleting-v1",
];
/// D01-CH-12: the names that exist on the PTY route side.
pub const PTY_ROUTE_VERBS: [&str; 3] = [
    "inject-exact-target",
    "register-create-only",
    "delete-owned-session",
];
/// D01-CH-13: measured overlap between the two vocabularies.
pub const VERB_NAME_OVERLAP: usize = 0;
