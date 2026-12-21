//! U18 — the project-context kernel. Pure: no fs, no clock, no randomness.
//!
//! It resolves a submission against the version the caller observed, bounds
//! the project id, and keeps the session time and the update time apart. It
//! reads no store and no clock: the instant of a save is the caller's `at`,
//! and a save without one is refused rather than stamped with now
//! (`E.md:69` — 없는 세션 시각을 현재 시각으로 만들지 않는다).
//!
//! The merge/replace rule here is the **proposed** one: `E.md:45` holds the
//! semantics pending the SSOT decision and the #1382 resumption, so nothing
//! below claims to match a shipped Brain build.
//!
//! Every provisional public name in this unit lives here, in one place.

#![forbid(unsafe_code)]

use serde_json::{Map, Value};

/// What a save settled as.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    /// The submission resolves against the observed version.
    Saved,
    /// The editor's base is not the current revision; both sides are kept.
    Conflict,
    /// There is no stored context for this project.
    FoundFalse,
    /// A named refusal; nothing is resolved.
    Refused,
}

impl State {
    /// The wire name. Provisional names live in exactly one place: here.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Saved => "saved",
            Self::Conflict => "conflict",
            Self::FoundFalse => "found_false",
            Self::Refused => "refused",
        }
    }
}

/// Merge keeps what was omitted; replace uses exactly the submitted set.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Omitted values are kept; an explicitly submitted array replaces wholly.
    Merge,
    /// The submitted field set is the whole resolved set.
    Replace,
}

/// What the caller asked for, already parsed by the boundary.
#[derive(Debug, Default, Clone)]
pub struct Request {
    /// `None` when absent or not one of the two words.
    pub mode: Option<Mode>,
    /// The project this context belongs to.
    pub project_id: String,
    /// The instant of this save, supplied by the caller. The kernel has none.
    pub at: Option<String>,
    /// The revision the editor based its submission on.
    pub base_revision: Option<i64>,
    /// The fields the caller submitted.
    pub submitted: Map<String, Value>,
    /// The revision the store is at now.
    pub current_revision: Option<i64>,
    /// The stored context, when there is one.
    pub current: Option<Map<String, Value>>,
}

/// The two times, kept apart.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Times {
    /// The session time, as text, exactly as it was given or stored.
    pub session: Option<String>,
    /// The update time: this save's `at`.
    pub updated: Option<String>,
    /// `Some(true)` when a stored session time could not be converted.
    pub pending_conversion: Option<bool>,
    /// Whether the session time changed; `None` when it cannot be compared.
    pub session_changed: Option<bool>,
}

/// The kernel's whole answer.
#[derive(Debug, Clone, PartialEq)]
pub struct Resolution {
    /// What this save settled as.
    pub state: State,
    /// The resolved field set, when one was resolved.
    pub resolved: Option<Map<String, Value>>,
    /// Fields whose value this submission changes.
    pub changed_fields: Vec<String>,
    /// Fields carried over untouched.
    pub kept_fields: Vec<String>,
    /// Fields an explicit empty array emptied.
    pub cleared_fields: Vec<String>,
    /// The two times.
    pub times: Times,
    /// Named refusals, each reported once.
    pub refusals: Vec<&'static str>,
}

/// Inclusive upper bound on a project id, in characters (`E.md:55`).
pub const MAX_PROJECT_ID_CHARS: usize = 512;

/// The field carrying the session instant. It is a **time**, reported under
/// `times`, and never one of the resolved context fields.
pub const SESSION_FIELD: &str = "last_session";

/// The refusals of this unit, in the order they are reported.
pub const REFUSALS: [&str; 6] = [
    "project_context/mode_absent",
    "project_context/project_id_too_long",
    "project_context/null_not_agreed",
    "project_context/at_absent",
    "project_context/time_unparseable_not_replaced",
    "project_context/payload_must_be_object",
];

/// A refused answer: nothing is resolved, and no value is carried.
fn refused(refusals: Vec<&'static str>) -> Resolution {
    Resolution {
        state: State::Refused,
        resolved: None,
        changed_fields: Vec::new(),
        kept_fields: Vec::new(),
        cleared_fields: Vec::new(),
        times: Times::default(),
        refusals,
    }
}

/// Resolve a submission against the observed version. Pure.
///
/// Order: the named refusals first (each checked separately, all reported),
/// then the revision comparison, then the field rule and the times. A refusal
/// or a conflict resolves nothing at all, so neither can clear a stored field.
#[must_use]
pub fn resolve(request: &Request) -> Resolution {
    let mut refusals: Vec<&'static str> = Vec::new();
    if request.mode.is_none() {
        refusals.push(REFUSALS[0]);
    }
    if request.project_id.chars().count() > MAX_PROJECT_ID_CHARS {
        refusals.push(REFUSALS[1]);
    }
    // An explicit null is never a clear: `[]` empties an array, `null` is
    // refused until it is separately agreed (`E.md:49`).
    if request.submitted.values().any(Value::is_null) {
        refusals.push(REFUSALS[2]);
    }
    if request.at.is_none() {
        refusals.push(REFUSALS[3]);
    }
    // A submitted time that cannot be converted is refused rather than stored:
    // accepting it would replace a convertible one. A *stored* one is kept
    // verbatim instead - see `times` below (`E.md:77`).
    if request
        .submitted
        .get(SESSION_FIELD)
        .and_then(Value::as_str)
        .is_some_and(|text| instant_of(text).is_none())
    {
        refusals.push(REFUSALS[4]);
    }
    if !refusals.is_empty() {
        return refused(refusals);
    }

    let current = request.current.clone().unwrap_or_default();
    let times = times_of(request, &current);

    // A read: nothing submitted, no base to compare, and nothing stored.
    if request.current.is_none() && request.submitted.is_empty() && request.base_revision.is_none()
    {
        return Resolution {
            state: State::FoundFalse,
            resolved: None,
            times,
            ..refused(Vec::new())
        };
    }

    // The editor's base must be the revision the store is at; otherwise both
    // sides are preserved and nothing is applied (`E.md:51`, E03-R).
    if request.base_revision.unwrap_or(0) != request.current_revision.unwrap_or(0) {
        return Resolution {
            state: State::Conflict,
            resolved: None,
            times,
            ..refused(Vec::new())
        };
    }

    let (resolved, changed_fields, kept_fields, cleared_fields) = apply(
        request.mode.unwrap_or(Mode::Merge),
        &request.submitted,
        &current,
    );
    Resolution {
        state: State::Saved,
        resolved: Some(resolved),
        changed_fields,
        kept_fields,
        cleared_fields,
        times,
        refusals: Vec::new(),
    }
}

/// The field rule. The session time is not a context field and is excluded
/// from every set here.
///
/// Merge: an omitted key is kept; a submitted key replaces wholly, so a
/// submitted `[]` empties that array **and only that array** (`E.md:55`) —
/// `[]` and an omitted key are two different submissions.
/// Replace: the resolved set is exactly the submitted set, so an unsubmitted
/// key is absent afterwards (`E.md:49`).
fn apply(
    mode: Mode,
    submitted: &Map<String, Value>,
    current: &Map<String, Value>,
) -> (Map<String, Value>, Vec<String>, Vec<String>, Vec<String>) {
    let mut resolved = match mode {
        Mode::Merge => without_session(current),
        Mode::Replace => Map::new(),
    };
    let mut changed = Vec::new();
    let mut cleared = Vec::new();

    for (name, value) in submitted {
        if name == SESSION_FIELD {
            continue;
        }
        if value.as_array().is_some_and(Vec::is_empty) {
            cleared.push(name.clone());
        } else if current.get(name) != Some(value) {
            changed.push(name.clone());
        }
        resolved.insert(name.clone(), value.clone());
    }

    // Kept: only a merge keeps anything, and only what it was not asked about.
    let kept = match mode {
        Mode::Merge => without_session(current)
            .keys()
            .filter(|name| !submitted.contains_key(*name))
            .cloned()
            .collect(),
        Mode::Replace => Vec::new(),
    };
    changed.sort();
    cleared.sort();
    (resolved, changed, kept, cleared)
}

fn without_session(fields: &Map<String, Value>) -> Map<String, Value> {
    fields
        .iter()
        .filter(|(name, _)| name.as_str() != SESSION_FIELD)
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect()
}

/// The two times, kept apart (`E.md:69`).
///
/// `session` is the submitted session time, or the stored one, or **nothing**:
/// a missing session time is never filled with `at`. `updated` is this save's
/// `at`. A stored session time that cannot be converted is kept verbatim and
/// reported as `pending_conversion`, never replaced (`E.md:77`).
fn times_of(request: &Request, current: &Map<String, Value>) -> Times {
    let submitted = request
        .submitted
        .get(SESSION_FIELD)
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let stored = current
        .get(SESSION_FIELD)
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);

    let session = submitted.clone().or_else(|| stored.clone());
    let pending = session
        .as_deref()
        .is_some_and(|text| instant_of(text).is_none())
        .then_some(true);

    // Comparable only when both sides exist and both convert. A missing time
    // is a third answer, not `false` (E04-B).
    let session_changed = match (submitted.as_deref(), stored.as_deref()) {
        (Some(new), Some(old)) => match (instant_of(new), instant_of(old)) {
            (Some(new), Some(old)) => Some(new != old),
            _ => None,
        },
        _ => None,
    };

    Times {
        session,
        updated: request.at.clone(),
        pending_conversion: pending,
        session_changed,
    }
}

/// An RFC 3339 instant as milliseconds from the epoch, or `None` if the text
/// is not one. Pure and total: no clock, no locale, no allocation beyond the
/// parse. Two spellings of one instant give one number, which is what makes
/// `+09:00` and `Z` compare equal (E04-B).
#[must_use]
pub fn instant_of(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    if bytes.len() < 20 || bytes[4] != b'-' || bytes[7] != b'-' || bytes[10] != b'T' {
        return None;
    }
    let year: i64 = text.get(0..4)?.parse().ok()?;
    let month: i64 = text.get(5..7)?.parse().ok()?;
    let day: i64 = text.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (hour, minute, second): (i64, i64, i64) = (
        text.get(11..13)?.parse().ok()?,
        text.get(14..16)?.parse().ok()?,
        text.get(17..19)?.parse().ok()?,
    );
    if bytes[13] != b':' || bytes[16] != b':' || hour > 23 || minute > 59 || second > 60 {
        return None;
    }

    let mut rest = text.get(19..)?;
    let mut millis = 0_i64;
    if let Some(fraction) = rest.strip_prefix('.') {
        let digits: String = fraction.chars().take_while(char::is_ascii_digit).collect();
        if digits.is_empty() {
            return None;
        }
        let scaled = format!("{digits:0<3}");
        millis = scaled.get(0..3)?.parse().ok()?;
        rest = rest.get(1 + digits.len()..)?;
    }

    // The offset. `Z` and `+00:00` are the same thing; a naive time is not an
    // instant at all and is refused rather than assumed to be UTC.
    let offset_minutes = if rest == "Z" || rest == "z" {
        0
    } else {
        let sign = match rest.as_bytes().first() {
            Some(b'+') => 1,
            Some(b'-') => -1,
            _ => return None,
        };
        if rest.len() != 6 || rest.as_bytes()[3] != b':' {
            return None;
        }
        let hours: i64 = rest.get(1..3)?.parse().ok()?;
        let minutes: i64 = rest.get(4..6)?.parse().ok()?;
        if hours > 23 || minutes > 59 {
            return None;
        }
        sign * (hours * 60 + minutes)
    };

    let days = days_from_civil(year, month, day);
    let seconds = days * 86_400 + hour * 3_600 + minute * 60 + second - offset_minutes * 60;
    Some(seconds * 1_000 + millis)
}

/// Days from 1970-01-01, by Howard Hinnant's civil-from-days inverse. Pure
/// integer arithmetic: no calendar library and no clock.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let day_of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}
