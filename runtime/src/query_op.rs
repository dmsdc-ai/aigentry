//! E02 — the JSON boundary of [`crate::query`].
//!
//! Same convention as [`crate::precheck`]: one `dispatch(op, payload)`, ops it
//! does not own refused without running anything, its own namespaced errors.
//!
//! Strict reading, and the facts it exists to protect are the three absences:
//!
//! * an absent `snapshot` is **not observed** — not an empty store. The
//!   kernel answers `snapshot_not_observed`, because an empty list read by a
//!   caller means "you have nothing", which is a claim nobody made.
//! * an absent or empty `scopes` is **not stated** — not every scope.
//! * a malformed fact is a named refusal, and nothing is coerced: `since` as
//!   a string, a float or a number too large for the clock is refused rather
//!   than read as `0`, which would silently widen the window; a scope word
//!   that is not a scope (`*`, `all`, the empty string) is refused rather than
//!   read as "all of them".
//!
//! No caller string is echoed except the entry ids and the scope words the
//! kernel itself reports back, both of which the caller needs to read its own
//! answer.
//!
//! # BEYOND THE STATED SHAPE
//!
//! The answer is a **superset** of `Answer::Entries { entries, scope_applied,
//! generation }` and `Answer::Unconfirmed { reason }`. A caller written
//! against those four names keeps working; everything below is additional and
//! is declared here so that nobody has to discover it from a payload.
//!
//! | added | where | why |
//! |---|---|---|
//! | `section` | both answers | the section every answer on this wire carries |
//! | `state` | both answers | `"entries"` or `"unconfirmed"`, so the two shapes are told apart by a field rather than inferred from an absent list — which is the reading this module exists to prevent |
//! | `matched` | entries | the count, so a caller need not re-count to report one |
//! | `completeness` | entries | `"complete"` or `"partial"`; a cancelled or cut read must be marked partial |
//! | `storable_as_complete` | both answers | `false` whenever a list may not be stored as a complete one, including on every unconfirmed answer |
//! | `Snapshot.cancelled` | input | the reader says it stopped early; there is no other way for it to say so |
//! | `Completeness` | kernel type | the partial marking has to be a value somewhere, and an unconfirmed reason is the wrong place because the gathered entries are still returned |
//!
//! Each entry carries `id`, `category`, `source`, `scope`, `recorded_at` and
//! `tags`. Input accepts `snapshot`, `filter` and `limit`, and nothing else.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::query::{answer, Answer, Completeness, Entry, Filter, Scope, Snapshot};

/// The single entry point. Only `"query"` is owned here.
///
/// # Errors
/// An unsupported op, a payload that is not an object, or a malformed fact.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "query" => query(payload),
        _ => Err("query/unsupported-op"),
    }
}

fn query(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload.as_object().ok_or("query/payload-must-be-object")?;
    let snapshot = snapshot_of(obj.get("snapshot"))?;
    let filter = filter_of(obj.get("filter"))?;
    let limit = limit_of(obj.get("limit"))?;
    Ok(render(&answer(snapshot.as_ref(), &filter, limit)))
}

// ------------------------------------------------------------------ reading

/// A whole, non-negative number this clock can hold. A float is refused even
/// when it looks whole: `1.0` is not a reading of a counter, and `1e400` is
/// not a reading of anything. Coercing either to `0` would widen a `since`
/// window to the whole store.
fn whole(value: &Value, error: &'static str) -> Result<u64, &'static str> {
    value.as_u64().ok_or(error)
}

fn text(value: Option<&Value>, error: &'static str) -> Result<Option<String>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(error),
    }
}

fn tags_of(value: Option<&Value>, error: &'static str) -> Result<Vec<String>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(rows)) => rows
            .iter()
            .map(|row| row.as_str().map(str::to_string).ok_or(error))
            .collect(),
        Some(_) => Err(error),
    }
}

/// The stated scopes. An absent or empty list stays empty here: whether that
/// is an answer or a refusal is the kernel's to say, in one place.
fn scopes_of(value: Option<&Value>) -> Result<Vec<Scope>, &'static str> {
    let words = match value {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(rows)) => rows
            .iter()
            .map(|row| {
                row.as_str()
                    .map(str::to_string)
                    .ok_or("query/invalid-scope")
            })
            .collect::<Result<Vec<String>, _>>()?,
        Some(_) => return Err("query/invalid-scope"),
    };
    words
        .iter()
        .map(|word| crate::query::scope_of(word).ok_or("query/invalid-scope"))
        .collect()
}

fn filter_of(value: Option<&Value>) -> Result<Filter, &'static str> {
    let obj = match value {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(obj)) => obj.clone(),
        Some(_) => return Err("query/invalid-filter"),
    };
    Ok(Filter {
        category: text(obj.get("category"), "query/invalid-category")?,
        source: text(obj.get("source"), "query/invalid-source")?,
        since: match obj.get("since") {
            None | Some(Value::Null) => None,
            Some(v) => Some(whole(v, "query/invalid-since")?),
        },
        tags: tags_of(obj.get("tags"), "query/invalid-tags")?,
        scopes: scopes_of(obj.get("scopes"))?,
    })
}

/// The snapshot. **Absent is not observed**, and this is the one place that
/// distinction is made: `null` and a missing key both mean nobody looked,
/// while `{"generation": g, "entries": []}` means somebody looked and found
/// nothing, which is a fact and answers as an empty list.
fn snapshot_of(value: Option<&Value>) -> Result<Option<Snapshot>, &'static str> {
    let obj = match value {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Object(obj)) => obj,
        Some(_) => return Err("query/invalid-snapshot"),
    };
    let generation = whole(
        obj.get("generation").ok_or("query/invalid-generation")?,
        "query/invalid-generation",
    )?;
    let rows = match obj.get("entries") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(rows)) => rows.clone(),
        Some(_) => return Err("query/invalid-entries"),
    };
    let mut entries = Vec::with_capacity(rows.len());
    for row in &rows {
        let row = row.as_object().ok_or("query/invalid-entry")?;
        entries.push(Entry {
            id: text(row.get("id"), "query/invalid-entry")?.ok_or("query/invalid-entry")?,
            category: text(row.get("category"), "query/invalid-entry")?.unwrap_or_default(),
            source: text(row.get("source"), "query/invalid-entry")?.unwrap_or_default(),
            scope: crate::query::scope_of(
                &text(row.get("scope"), "query/invalid-scope")?.ok_or("query/invalid-scope")?,
            )
            .ok_or("query/invalid-scope")?,
            recorded_at: match row.get("recorded_at") {
                None | Some(Value::Null) => 0,
                Some(v) => whole(v, "query/invalid-recorded-at")?,
            },
            tags: tags_of(row.get("tags"), "query/invalid-tags")?,
            // An entry that does not say which version it came from is read as
            // the snapshot's own: the adapter states the version once.
            generation: match row.get("generation") {
                None | Some(Value::Null) => generation,
                Some(v) => whole(v, "query/invalid-generation")?,
            },
        });
    }
    Ok(Some(Snapshot {
        generation,
        entries,
        cancelled: match obj.get("cancelled") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            Some(_) => return Err("query/invalid-cancelled"),
        },
    }))
}

/// `limit: 0` is zero entries, not "no limit". Absent is this kernel's own
/// maximum. A float or a negative number is refused, never rounded.
fn limit_of(value: Option<&Value>) -> Result<Option<u64>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(v) => Ok(Some(whole(v, "query/invalid-limit")?)),
    }
}

// ----------------------------------------------------------------- rendering

fn entry_json(entry: &Entry) -> Value {
    json!({
        "id": entry.id,
        "category": entry.category,
        "source": entry.source,
        "scope": entry.scope.word(),
        "recorded_at": entry.recorded_at,
        "tags": entry.tags,
    })
}

/// The answer, under the kernel's own names. `state` tells the two shapes
/// apart in one field, so no caller has to infer "unconfirmed" from an absent
/// list — which is exactly the reading this unit exists to prevent.
fn render(answer: &Answer) -> Value {
    match answer {
        Answer::Entries {
            entries,
            scope_applied,
            generation,
            completeness,
        } => json!({
            "section": "E02",
            "state": "entries",
            "entries": entries.iter().map(entry_json).collect::<Vec<_>>(),
            "matched": entries.len(),
            "scope_applied": scope_applied.iter().map(Scope::word).collect::<Vec<_>>(),
            "generation": generation,
            "completeness": match completeness {
                Completeness::Complete => "complete",
                Completeness::Partial => "partial",
            },
            "storable_as_complete": matches!(completeness, Completeness::Complete),
        }),
        Answer::Unconfirmed { reason } => json!({
            "section": "E02",
            "state": "unconfirmed",
            "reason": reason.word(),
            // Said in the answer, not left to the reader: this is not a result.
            "entries": Value::Null,
            "storable_as_complete": false,
        }),
    }
}
