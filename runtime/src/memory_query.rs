//! U17 — the memory query kernel. Pure: no fs, no clock, no randomness.
//!
//! It decides two things and nothing else: which of a caller's filters are
//! admissible, and what the public value limits allow. It reads no store, so
//! it never returns an entry and can never report an unreadable store as an
//! empty one — that distinction is the read model's, and this kernel only
//! supplies the vocabulary for it.
//!
//! Every provisional public name in this unit lives here, in one place.

#![forbid(unsafe_code)]

/// What a read can assert about the version it looked at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    /// One consistent version was read.
    Ok,
    /// Nothing can be asserted: never an empty profile.
    Unknown,
    /// The caller withdrew the request; the partial result is not a list.
    Cancelled,
}

impl State {
    /// The wire name. Provisional names live in exactly one place: here.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Unknown => "unknown",
            Self::Cancelled => "cancelled",
        }
    }
}

/// What the caller asked for, already parsed by the boundary.
#[derive(Debug, Default, Clone)]
pub struct Selection {
    /// Filter names exactly as the caller gave them.
    pub filters: Vec<String>,
    /// Scope names the `scopes` filter asked for.
    pub scopes: Vec<String>,
    /// The confidence of the entry under consideration, when one is given.
    pub confidence: Option<f64>,
    /// The character count of its content, when one is given.
    pub content_chars: Option<u64>,
    /// `Some(Err(()))` is a limit that was present but not an integer.
    pub limit: Option<Result<u64, ()>>,
    /// The caller withdrew the request before it settled.
    pub cancelled: bool,
}

/// The kernel's whole answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Admission {
    /// The state this selection can be read in.
    pub state: State,
    /// Admissible filter names, in the supported order. Never a foreign name.
    pub accepted_filters: Vec<&'static str>,
    /// Named refusals, in the supported order, each reported once.
    pub refusals: Vec<&'static str>,
    /// The admitted limit, when one was given and is an integer.
    pub limit: Option<u64>,
}

/// The filters E02 selects on (**provisional**), in their reported order.
pub const SUPPORTED_FILTERS: [&str; 7] = [
    "category",
    "source",
    "since",
    "tags",
    "scopes",
    // The two public value limits of E01-B are selections too, and the read
    // model admits them by these names: one vocabulary on both surfaces.
    "confidence",
    "content_chars",
];

/// The scopes a selection may name (**provisional**).
pub const SUPPORTED_SCOPES: [&str; 3] = ["global", "project", "session"];

/// Inclusive upper bound on an entry's content, in characters (`E.md:19`).
pub const MAX_CONTENT_CHARS: u64 = 4096;

/// The refusals of this unit, in the order they are reported.
pub const REFUSALS: [&str; 9] = [
    "memory_query/confidence_out_of_range",
    "memory_query/content_too_long",
    "memory_query/unsupported_scope",
    "memory_query/unknown_filter",
    "memory_query/limit_must_be_integer",
    "memory_query/store_unreadable",
    "memory_query/payload_must_be_object",
    // Read-side names. The kernel opens no store, so it never emits these
    // two; they are listed here because this is the unit's one vocabulary
    // and a caller must be able to tell these unknowns apart (UnitReview2 Y3).
    "memory_query/version_moved",
    "memory_query/query_must_be_string",
];

/// Decide admissibility. Pure.
///
/// Each check is made separately and reported separately: a confidence out of
/// range never hides a content that is too long, and neither hides an unknown
/// filter. A refusal means nothing was read, so the state is `unknown`; a
/// withdrawn request is `cancelled` and admits nothing at all.
#[must_use]
pub fn admit(selection: &Selection) -> Admission {
    let mut refusals: Vec<&'static str> = Vec::new();

    if selection
        .confidence
        .is_some_and(|value| !(0.0..=1.0).contains(&value))
    {
        refusals.push(REFUSALS[0]);
    }
    if selection
        .content_chars
        .is_some_and(|chars| chars > MAX_CONTENT_CHARS)
    {
        refusals.push(REFUSALS[1]);
    }
    if selection
        .scopes
        .iter()
        .any(|scope| !SUPPORTED_SCOPES.contains(&scope.as_str()))
    {
        refusals.push(REFUSALS[2]);
    }
    if selection
        .filters
        .iter()
        .any(|name| !SUPPORTED_FILTERS.contains(&name.as_str()))
    {
        refusals.push(REFUSALS[3]);
    }
    if selection.limit == Some(Err(())) {
        refusals.push(REFUSALS[4]);
    }

    if selection.cancelled {
        return Admission {
            state: State::Cancelled,
            accepted_filters: Vec::new(),
            refusals,
            limit: None,
        };
    }
    if !refusals.is_empty() {
        return Admission {
            state: State::Unknown,
            accepted_filters: Vec::new(),
            refusals,
            limit: None,
        };
    }
    let accepted_filters = SUPPORTED_FILTERS
        .into_iter()
        .filter(|name| selection.filters.iter().any(|given| given == name))
        .collect();
    Admission {
        state: State::Ok,
        accepted_filters,
        refusals,
        limit: selection.limit.and_then(Result::ok),
    }
}
