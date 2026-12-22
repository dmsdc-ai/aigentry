//! Which integrity steps may be `not_applicable`, per target kind.
//!
//! The designer's table is `shared/contracts/integrity-scope.tsv`; this module
//! is that table as a compile-time constant plus a pure lookup. Nothing here
//! reads a clock, a file or an environment: a target kind goes in, the row
//! comes out.
//!
//! Two things the table does **not** decide, stated so a reader does not have
//! to infer them:
//!
//! * Steps 1-4 (path safety, size limit, bytes and format, record digest) may
//!   never be inapplicable, for any kind. The `empty store` row of the tsv
//!   marks `s4_record_digest` "may be n/a"; the one-sentence rule above it, and
//!   the unit that commissioned this table, say never. The stricter reading is
//!   encoded here and the conflict is the designer's to settle — an empty store
//!   still reads as `Partial`, through `passed == 0`, so nothing is lost by
//!   refusing the shortcut.
//! * A caller's `not_applicable` for a step the row permits narrows the scope
//!   the verdict speaks about. It does not make the verdict wrong, and it is
//!   never silent: [`crate::integrity_op::SCOPE_NARROWED`] says so, with the
//!   kind it was narrowed for.

use crate::integrity::{Step, TargetKind, STEP_ORDER};

/// A caller declared a step inapplicable that this target kind must always
/// check. **Provisional**, stated here only.
pub const NOT_PERMITTED: &str = "integrity/not_applicable_not_permitted_for_kind";

/// One row of the table: a target kind, and for each step in [`STEP_ORDER`]
/// whether that kind may leave it unchecked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScopeRow {
    /// The kind word, as the caller states it on the wire.
    pub kind: &'static str,
    /// `may_be_not_applicable[i]` is for `STEP_ORDER[i]`.
    pub may_be_not_applicable: [bool; STEP_ORDER.len()],
    /// Where the row comes from, for a reader who doubts it.
    pub source: &'static str,
}

/// The table, in the tsv's order. Six rows, because the tsv has six.
pub const KINDS: [ScopeRow; 6] = [
    ScopeRow {
        kind: "entry",
        // One entry has no order to replay, names no checkpoint, belongs to no
        // manifest.
        may_be_not_applicable: [false, false, false, false, true, true, true],
        source: "G.md:195 입출력; G.md:197 전이",
    },
    ScopeRow {
        kind: "checkpoint",
        // Head/base is what a checkpoint is; a lone checkpoint is not a set.
        may_be_not_applicable: [false, false, false, false, false, false, true],
        source: "G.md:197",
    },
    ScopeRow {
        kind: "store dense or compacted",
        // A live store has no manifest unless one was published.
        may_be_not_applicable: [false, false, false, false, false, false, true],
        source: "G.md:197; cand2 runtime/fixtures/*",
    },
    ScopeRow {
        kind: "backup set",
        // The manifest comparison is the point of a backup check.
        may_be_not_applicable: [false; STEP_ORDER.len()],
        source: "G.md:197; G.md:65",
    },
    ScopeRow {
        kind: "receipt",
        // A receipt is not a sequence; conflict comparison is its own step.
        may_be_not_applicable: [false, false, false, false, true, false, true],
        source: "G.md:197",
    },
    ScopeRow {
        kind: "empty store",
        // s4 is `false` against the tsv, on purpose: see the module note.
        may_be_not_applicable: [false, false, false, false, true, true, true],
        source: "G.md:197; R-U14-1 forces Partial at passed == 0",
    },
];

/// The kind words [`TargetKind`] already speaks, each pointing at the row it
/// means. These are the names on the wire today and they keep working; the
/// table's own words are accepted beside them.
const ALIASES: [(TargetKind, &str); 4] = [
    (TargetKind::Store, "store dense or compacted"),
    (TargetKind::Checkpoint, "checkpoint"),
    (TargetKind::Backup, "backup set"),
    // A journal is an ordered run of records with no manifest of its own —
    // the same scope as a dense store.
    (TargetKind::Journal, "store dense or compacted"),
];

/// The row for a stated kind word, or `None` if the table does not name it.
#[must_use]
pub fn row_for(kind: &str) -> Option<&'static ScopeRow> {
    let named = ALIASES
        .iter()
        .find(|(alias, _)| alias.name() == kind)
        .map_or(kind, |(_, row)| *row);
    KINDS.iter().find(|row| row.kind == named)
}

/// Every kind word a caller may state: the table's own, plus the aliases.
#[must_use]
pub fn known_kinds() -> Vec<&'static str> {
    let mut words: Vec<&'static str> = KINDS.iter().map(|row| row.kind).collect();
    for (alias, _) in ALIASES {
        if !words.contains(&alias.name()) {
            words.push(alias.name());
        }
    }
    words
}

/// Whether `kind` may leave `step` unchecked.
///
/// An unknown kind permits nothing: the caller is refused for the kind before
/// this is ever asked, and a default of "permitted" would be the wrong way to
/// be wrong.
#[must_use]
pub fn permits_not_applicable(kind: &str, step: Step) -> bool {
    let Some(row) = row_for(kind) else {
        return false;
    };
    STEP_ORDER
        .iter()
        .position(|known| *known == step)
        .is_some_and(|index| row.may_be_not_applicable[index])
}
