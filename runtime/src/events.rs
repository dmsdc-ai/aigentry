//! C10 / B05 — event query, offline and pure.
//!
//! A Rust reading of the staged JS logger query reader
//! (`logger/dist/query.js`), kept compatible on the measured subset. The JS
//! sync API is untouched; this is a second, independent implementation of the
//! same filtering semantics, not a replacement for it.
//!
//! What is deliberately *not* here: the file system, the clock and the
//! network. The JS reader lists and reads a telemetry directory itself; this
//! function instead receives the files it should consider, already ordered by
//! the caller, and never discovers, sorts or reads anything. Everything that
//! needs a clock — `since` and `until` — is refused explicitly rather than
//! approximated (see [`query`]).

use serde_json::{Map, Value};

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/// One already-read log file, as the caller hands it over.
#[derive(Debug, Clone, PartialEq, Eq)]
struct FileInput<'a> {
    emitter: &'a str,
    /// The file's date stamp. Carried for the emitter/date identity only; this
    /// function never compares dates, because date filtering is the clock-bound
    /// part that is refused.
    #[allow(dead_code)]
    date: &'a str,
    content: &'a str,
}

/// The measured option set. Any other key is refused rather than ignored, so a
/// caller cannot believe an unsupported filter was applied.
#[derive(Debug, Clone, Default)]
struct Options<'a> {
    kind: Option<&'a str>,
    role: Option<&'a str>,
    emitter: Option<&'a str>,
    limit: Option<u64>,
    jq_filter: Option<&'a str>,
}

/// Option keys this implementation honours. `since` and `until` are knowingly
/// absent: both are parsed by the JS against a wall clock, and this module has
/// no clock. Supporting them approximately would silently broaden the filter,
/// so they are refused by name instead.
const KNOWN_KEYS: &[&str] = &["files", "kind", "role", "emitter", "limit", "jqFilter"];

/// Read an optional string option, refusing a present-but-wrong-typed one.
fn opt_str<'a>(
    obj: &'a Map<String, Value>,
    key: &str,
    err: &'static str,
) -> Result<Option<&'a str>, &'static str> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(err),
    }
}

fn parse_options(obj: &Map<String, Value>) -> Result<Options<'_>, &'static str> {
    for key in obj.keys() {
        if key == "since" {
            return Err("unsupported_option_since");
        }
        if key == "until" {
            return Err("unsupported_option_until");
        }
        if !KNOWN_KEYS.contains(&key.as_str()) {
            return Err("unknown_option");
        }
    }
    let limit = match obj.get("limit") {
        None | Some(Value::Null) => None,
        Some(v) => Some(v.as_u64().ok_or("limit_must_be_u64")?),
    };
    let jq_filter = opt_str(obj, "jqFilter", "jq_filter_must_be_string")?;
    // Validate the expression once, against itself, before any row is read. It
    // used to be checked lazily per matched row, so a malformed filter over
    // data that matched nothing came back `Ok` — reporting success for an
    // option that was never judged. An option's validity cannot depend on how
    // many rows happen to survive the other filters.
    if let Some(expr) = jq_filter {
        check_jq(expr)?;
    }
    Ok(Options {
        kind: opt_str(obj, "kind", "kind_must_be_string")?,
        role: opt_str(obj, "role", "role_must_be_string")?,
        emitter: opt_str(obj, "emitter", "emitter_must_be_string")?,
        limit,
        jq_filter,
    })
}

/// The caller's file list, in the caller's order. The order is used as given:
/// the JS sorts by date then emitter after listing a directory, but ordering
/// is the caller's responsibility here and is never silently re-imposed.
fn parse_files(value: Option<&Value>) -> Result<Vec<FileInput<'_>>, &'static str> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let array = value.as_array().ok_or("files_must_be_array")?;
    array
        .iter()
        .map(|entry| {
            let obj = entry.as_object().ok_or("file_must_be_object")?;
            Ok(FileInput {
                emitter: obj
                    .get("emitter")
                    .and_then(Value::as_str)
                    .ok_or("file_emitter_must_be_string")?,
                date: obj
                    .get("date")
                    .and_then(Value::as_str)
                    .ok_or("file_date_must_be_string")?,
                content: obj
                    .get("content")
                    .and_then(Value::as_str)
                    .ok_or("file_content_must_be_string")?,
            })
        })
        .collect()
}

// ---------------------------------------------------------------------------
// The jq subset — a dot path, nothing more.
// ---------------------------------------------------------------------------

/// Judge the expression on its own, with no event in hand. Called once per
/// query from `parse_options`, so the answer cannot depend on the data.
fn check_jq(expr: &str) -> Result<(), &'static str> {
    let trimmed = expr.trim();
    if trimmed == "." || trimmed.is_empty() || trimmed.starts_with('.') {
        return Ok(());
    }
    Err("jq_filter_must_start_with_dot")
}

/// Apply the minimal jq-subset expression the JS supports: a dot path.
///
/// Measured behaviour, reproduced exactly:
///
/// * `"."` and `""` return the event unchanged.
/// * Anything not starting with `.` is an error, not an empty result.
/// * Empty segments are skipped, so `.payload..id` == `.payload.id`.
/// * Descending into a non-object (including a string or `null`) yields
///   nothing, which surfaces as a JSON `null` row — *not* as a dropped row.
/// * A missing key likewise yields `null`.
fn apply_jq<'a>(event: &'a Value, expr: &str) -> Result<&'a Value, &'static str> {
    let trimmed = expr.trim();
    if trimmed == "." || trimmed.is_empty() {
        return Ok(event);
    }
    // Already validated by `check_jq` before any row was read; re-checked here
    // so this function stays correct if it is ever called on its own.
    check_jq(trimmed)?;
    let mut cur = event;
    for seg in trimmed[1..].split('.') {
        if seg.is_empty() {
            continue;
        }
        // `undefined` in the JS; a JSON document cannot hold it, so the absent
        // value is `null` — which is exactly what the JS serialises too.
        let Some(obj) = cur.as_object() else {
            return Ok(&Value::Null);
        };
        cur = obj.get(seg).unwrap_or(&Value::Null);
    }
    Ok(cur)
}

// ---------------------------------------------------------------------------
// The query
// ---------------------------------------------------------------------------

/// Query already-read event files.
///
/// Payload: `{"files":[{"emitter":…,"date":…,"content":…}], …options}` where
/// the options are `kind`, `role`, `emitter`, `limit` and `jqFilter`.
/// Answers `{"rows":[…],"matched":n,"scanned":n}`.
///
/// `since` and `until` are refused by name (`unsupported_option_since` /
/// `unsupported_option_until`): both are clock-relative in the JS, and this
/// function has no clock. An unrecognised option is also refused, so no caller
/// can assume a filter was applied that was not.
pub fn query(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload.as_object().ok_or("payload_must_be_object")?;
    let opts = parse_options(obj)?;
    let files = parse_files(obj.get("files"))?;

    let mut rows: Vec<Value> = Vec::new();
    let mut scanned: u64 = 0;

    'outer: for file in &files {
        // The emitter filter selects whole files, so an excluded file's lines
        // are never scanned — this is why it is the one filter that lowers
        // `scanned`.
        if opts.emitter.is_some_and(|want| want != file.emitter) {
            continue;
        }
        for raw in file.content.split('\n') {
            // Blank and whitespace-only lines are not events and are not
            // counted; a malformed non-blank line *is* counted as scanned and
            // then skipped, so `scanned - matched` stays meaningful.
            if raw.trim().is_empty() {
                continue;
            }
            scanned += 1;
            let Ok(event) = serde_json::from_str::<Value>(raw) else {
                continue;
            };
            if let Some(kind) = opts.kind {
                if event.get("kind").and_then(Value::as_str) != Some(kind) {
                    continue;
                }
            }
            if let Some(role) = opts.role {
                if event.get("role").and_then(Value::as_str) != Some(role) {
                    continue;
                }
            }
            rows.push(match opts.jq_filter {
                Some(expr) => apply_jq(&event, expr)?.clone(),
                None => event,
            });
            // The cap is tested *after* the push, exactly as the JS does. That
            // is why `limit: 0` still returns one row; see the unit check.
            if opts.limit.is_some_and(|cap| rows.len() as u64 >= cap) {
                break 'outer;
            }
        }
    }

    Ok(serde_json::json!({
        "rows": rows,
        "matched": rows.len(),
        "scanned": scanned,
    }))
}

/// Op entry point for the runtime table.
///
/// Narrow on purpose: one op, and it owns its own error vocabulary. The table
/// decides only who handles `events-query`; it never rewrites the answer, and
/// an op this module was not given stops here rather than falling through to a
/// handler body.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "events-query" => query(payload),
        _ => Err("unsupported_op"),
    }
}

// ---------------------------------------------------------------------------
// Unit checks. Every expectation below was first measured against the staged
// `logger/dist/query.js` on the same dummy fixtures (see `Events.md`); the
// numbers are transcribed from that run, not invented here.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The `alpha-2026-01-01` fixture: a match, a blank line, a whitespace
    /// line, a malformed non-blank line, and a second match.
    const ALPHA: &str = concat!(
        r#"{"kind":"task","role":"coder","emitted_at":"2026-01-01T01:00:00.000Z","payload":{"id":"t1","deep":{"n":1}}}"#,
        "\n\n   \n{not json\n",
        r#"{"kind":"gate","role":"tester","emitted_at":"2026-01-01T02:00:00.000Z","payload":{"id":"t2"}}"#,
        "\n",
    );

    /// The `beta-2026-01-02` fixture: an event with a nested payload, one with
    /// no payload at all, and one whose payload is a scalar.
    const BETA: &str = concat!(
        r#"{"kind":"task","role":"tester","emitted_at":"2026-01-02T01:00:00.000Z","payload":{"id":"t3","deep":{"n":3}}}"#,
        "\n",
        r#"{"kind":"task","role":"coder","emitted_at":"2026-01-02T02:00:00.000Z"}"#,
        "\n",
        r#"{"kind":"task","role":"coder","emitted_at":"2026-01-02T03:00:00.000Z","payload":"scalar"}"#,
        "\n",
    );

    fn files() -> Value {
        json!([
            { "emitter": "alpha", "date": "2026-01-01", "content": ALPHA },
            { "emitter": "beta", "date": "2026-01-02", "content": BETA },
        ])
    }

    fn run(extra: Value) -> Value {
        let mut obj = extra.as_object().expect("options object").clone();
        obj.insert("files".to_string(), files());
        query(&Value::Object(obj)).expect("query should succeed")
    }

    fn counts(out: &Value) -> (u64, u64) {
        (
            out["scanned"].as_u64().expect("scanned"),
            out["matched"].as_u64().expect("matched"),
        )
    }

    fn ids(out: &Value) -> Vec<String> {
        out["rows"]
            .as_array()
            .expect("rows")
            .iter()
            .map(|r| r["payload"]["id"].as_str().unwrap_or("-").to_string())
            .collect()
    }

    /// CH: `all :: scanned=6 matched=5`. The malformed non-blank line is
    /// scanned but never matched; blank and whitespace-only lines are not
    /// scanned at all.
    #[test]
    fn unfiltered_scan_counts_malformed_but_does_not_match_it() {
        let out = run(json!({}));
        assert_eq!(counts(&out), (6, 5));
        assert_eq!(ids(&out), ["t1", "t2", "t3", "-", "-"]);
    }

    /// CH: `kind=task :: scanned=6 matched=4`. Filtering never reduces
    /// `scanned` — every non-blank line was still read.
    #[test]
    fn kind_filter_matches_exactly() {
        let out = run(json!({ "kind": "task" }));
        assert_eq!(counts(&out), (6, 4));
    }

    /// CH: `role=coder :: scanned=6 matched=3`.
    #[test]
    fn role_filter_matches_exactly() {
        let out = run(json!({ "role": "coder" }));
        assert_eq!(counts(&out), (6, 3));
    }

    /// CH: `kind=task+role=coder :: scanned=6 matched=3`. Filters conjoin.
    #[test]
    fn kind_and_role_filters_conjoin() {
        let out = run(json!({ "kind": "task", "role": "coder" }));
        assert_eq!(counts(&out), (6, 3));
        assert_eq!(ids(&out), ["t1", "-", "-"]);
    }

    /// CH: `emitter=alpha :: scanned=3 matched=2`. The emitter filter drops
    /// whole files, so it *does* reduce `scanned`.
    #[test]
    fn emitter_filter_excludes_whole_files_from_scan() {
        let out = run(json!({ "emitter": "alpha" }));
        assert_eq!(counts(&out), (3, 2));
        assert_eq!(ids(&out), ["t1", "t2"]);
    }

    /// CH: `emitter=missing :: scanned=0 matched=0`.
    #[test]
    fn unknown_emitter_yields_nothing() {
        let out = run(json!({ "emitter": "nope" }));
        assert_eq!(counts(&out), (0, 0));
        assert!(out["rows"].as_array().expect("rows").is_empty());
    }

    // -- limits ------------------------------------------------------------

    /// CH: `limit=1 :: scanned=1`. The limit stops the scan itself, so
    /// `scanned` reflects where it stopped — it is not a total.
    #[test]
    fn limit_stops_the_scan_and_caps_scanned() {
        let out = run(json!({ "limit": 1 }));
        assert_eq!(counts(&out), (1, 1));
        assert_eq!(ids(&out), ["t1"]);
    }

    /// CH: `limit=2 :: scanned=3` — the blank and malformed lines between the
    /// two matches were scanned before the cap was reached.
    #[test]
    fn limit_two_scans_past_the_malformed_line() {
        let out = run(json!({ "limit": 2 }));
        assert_eq!(counts(&out), (3, 2));
        assert_eq!(ids(&out), ["t1", "t2"]);
    }

    /// CH: `limit=0 :: scanned=1 matched=1`. The JS tests the cap *after*
    /// pushing, so a zero limit still yields one row. Reproduced deliberately:
    /// compatibility on the measured subset includes this off-by-one.
    #[test]
    fn limit_zero_still_yields_one_row_like_the_js() {
        let out = run(json!({ "limit": 0 }));
        assert_eq!(counts(&out), (1, 1));
        assert_eq!(ids(&out), ["t1"]);
    }

    /// A limit larger than the data changes nothing.
    #[test]
    fn oversized_limit_is_inert() {
        let out = run(json!({ "limit": 99 }));
        assert_eq!(counts(&out), (6, 5));
    }

    // -- projection --------------------------------------------------------

    fn rows(out: &Value) -> Vec<Value> {
        out["rows"].as_array().expect("rows").clone()
    }

    /// CH: `jq=.` and `jq=empty` both return whole events.
    #[test]
    fn identity_filters_return_whole_events() {
        let dot = run(json!({ "jqFilter": "." }));
        let empty = run(json!({ "jqFilter": "" }));
        let none = run(json!({}));
        assert_eq!(rows(&dot), rows(&none));
        assert_eq!(rows(&empty), rows(&none));
    }

    /// CH: `jq=.payload.id :: rows=["t1","t2","t3",null,null]`. A row that
    /// projects to nothing is still a matched row — it becomes `null`, it is
    /// not dropped, and `matched` still counts it.
    #[test]
    fn projection_keeps_unprojectable_rows_as_null() {
        let out = run(json!({ "jqFilter": ".payload.id" }));
        assert_eq!(counts(&out), (6, 5));
        assert_eq!(
            rows(&out),
            vec![
                json!("t1"),
                json!("t2"),
                json!("t3"),
                Value::Null,
                Value::Null
            ]
        );
    }

    /// CH: `jq=.payload.deep.n :: rows=[1,null,3,null,null]`.
    #[test]
    fn projection_descends_nested_paths() {
        let out = run(json!({ "jqFilter": ".payload.deep.n" }));
        assert_eq!(
            rows(&out),
            vec![json!(1), Value::Null, json!(3), Value::Null, Value::Null]
        );
    }

    /// CH: `jq=.missing :: rows=[null × 5]`.
    #[test]
    fn missing_key_projects_to_null_for_every_row() {
        let out = run(json!({ "jqFilter": ".missing" }));
        assert_eq!(counts(&out), (6, 5));
        assert!(rows(&out).iter().all(Value::is_null));
    }

    /// CH: `jq=.payload.id scalar-parent :: rows=["t1",null,null]` — descending
    /// into the string payload `"scalar"` yields null rather than an error.
    #[test]
    fn descending_into_a_scalar_yields_null() {
        let out = run(json!({ "kind": "task", "role": "coder", "jqFilter": ".payload.id" }));
        assert_eq!(counts(&out), (6, 3));
        assert_eq!(rows(&out), vec![json!("t1"), Value::Null, Value::Null]);
    }

    /// CH: `jq=.payload..id` behaves as `.payload.id` — empty segments skipped.
    #[test]
    fn empty_path_segments_are_skipped() {
        let doubled = run(json!({ "jqFilter": ".payload..id" }));
        let single = run(json!({ "jqFilter": ".payload.id" }));
        assert_eq!(rows(&doubled), rows(&single));
    }

    /// CH: `jq=no-leading-dot :: THROWS`. The JS throws; here it is an error
    /// value, never an empty result that could be mistaken for "no matches".
    #[test]
    fn filter_without_leading_dot_is_refused() {
        let out = query(&json!({ "files": files(), "jqFilter": "payload" }));
        assert_eq!(out, Err("jq_filter_must_start_with_dot"));
    }

    /// CH: `jq+limit :: scanned=3 matched=2 rows=["t1","t2"]` — projection and
    /// the limit compose.
    #[test]
    fn projection_and_limit_compose() {
        let out = run(json!({ "jqFilter": ".payload.id", "limit": 2 }));
        assert_eq!(counts(&out), (3, 2));
        assert_eq!(rows(&out), vec![json!("t1"), json!("t2")]);
    }

    // -- order -------------------------------------------------------------

    /// The caller's file order is the output order, and is not re-sorted.
    #[test]
    fn caller_file_order_is_preserved() {
        let reversed = json!([
            { "emitter": "beta", "date": "2026-01-02", "content": BETA },
            { "emitter": "alpha", "date": "2026-01-01", "content": ALPHA },
        ]);
        let out = query(&json!({ "files": reversed, "jqFilter": ".payload.id" }))
            .expect("query should succeed");
        assert_eq!(
            rows(&out),
            vec![
                json!("t3"),
                Value::Null,
                Value::Null,
                json!("t1"),
                json!("t2")
            ]
        );
    }

    /// Within a file, line order is preserved.
    #[test]
    fn line_order_within_a_file_is_preserved() {
        let out = run(json!({ "emitter": "alpha", "jqFilter": ".payload.id" }));
        assert_eq!(rows(&out), vec![json!("t1"), json!("t2")]);
    }

    // -- refusals ----------------------------------------------------------

    /// `since`/`until` are clock-relative in the JS. With no clock here they
    /// are refused by name rather than approximated or quietly dropped.
    #[test]
    fn clock_bound_filters_are_refused_by_name() {
        assert_eq!(
            query(&json!({ "files": files(), "since": "1h" })),
            Err("unsupported_option_since")
        );
        assert_eq!(
            query(&json!({ "files": files(), "until": "1h" })),
            Err("unsupported_option_until")
        );
    }

    /// An unrecognised option is refused, never ignored: silently dropping a
    /// filter would answer a different question than the one asked.
    #[test]
    fn unknown_option_is_refused_not_ignored() {
        assert_eq!(
            query(&json!({ "files": files(), "baseDir": "/tmp" })),
            Err("unknown_option")
        );
    }

    #[test]
    fn malformed_payload_shapes_are_refused() {
        assert_eq!(query(&json!([])), Err("payload_must_be_object"));
        assert_eq!(
            query(&json!({ "files": "not-an-array" })),
            Err("files_must_be_array")
        );
        assert_eq!(query(&json!({ "files": [1] })), Err("file_must_be_object"));
        assert_eq!(
            query(&json!({ "files": [{ "date": "d", "content": "" }] })),
            Err("file_emitter_must_be_string")
        );
        assert_eq!(
            query(&json!({ "files": files(), "kind": 7 })),
            Err("kind_must_be_string")
        );
        assert_eq!(
            query(&json!({ "files": files(), "limit": -1 })),
            Err("limit_must_be_u64")
        );
    }

    /// No files is a valid, empty answer.
    #[test]
    fn absent_files_is_an_empty_result() {
        let out = query(&json!({})).expect("query should succeed");
        assert_eq!(counts(&out), (0, 0));
    }

    // -- wire route --------------------------------------------------------
    //
    // These call the shipped `crate::route` — the same function `main` hands
    // to `serve` — so the op table and this module are checked together.

    const OP: &str = "events-query";

    fn via_route(payload: Value) -> Result<Value, &'static str> {
        crate::route(OP, &payload)
    }

    /// A mixed valid/corrupt NDJSON sample arrives at the route and is
    /// projected: the corrupt line is scanned, never matched, and never
    /// surfaces in a row.
    #[test]
    fn route_serves_a_projected_query_over_a_corrupt_sample() {
        let out = via_route(json!({
            "files": files(),
            "kind": "task",
            "jqFilter": ".payload.id",
        }))
        .expect("route serves events-query");
        assert_eq!(counts(&out), (6, 4));
        assert_eq!(out["rows"], json!(["t1", "t3", Value::Null, Value::Null]));
    }

    /// The route answers the same thing the module does — it adds no filtering
    /// and rewrites no answer.
    #[test]
    fn route_does_not_rewrite_the_module_answer() {
        let payload = json!({ "files": files(), "role": "coder" });
        assert_eq!(via_route(payload.clone()), query(&payload));
    }

    /// A clock-bound filter is refused at the route with its own name, not
    /// silently applied and not flattened into a generic failure.
    #[test]
    fn route_refuses_unsupported_filters_explicitly() {
        assert_eq!(
            via_route(json!({ "files": files(), "since": "1h" })),
            Err("unsupported_option_since")
        );
        assert_eq!(
            via_route(json!({ "files": files(), "until": "1h" })),
            Err("unsupported_option_until")
        );
        assert_eq!(
            via_route(json!({ "files": files(), "baseDir": "/tmp" })),
            Err("unknown_option")
        );
    }

    /// An invalid payload shape is refused at the route.
    #[test]
    fn route_refuses_invalid_payloads() {
        assert_eq!(via_route(json!([])), Err("payload_must_be_object"));
        assert_eq!(
            via_route(json!({ "files": [{ "emitter": "a", "date": "d" }] })),
            Err("file_content_must_be_string")
        );
        assert_eq!(
            via_route(json!({ "files": files(), "limit": -1 })),
            Err("limit_must_be_u64")
        );
    }

    /// Every error is a fixed, caller-independent token: no path, no file
    /// content, no option value is echoed back on failure. A `&'static str`
    /// cannot carry caller data, and this pins the intent.
    #[test]
    fn failures_echo_no_caller_supplied_data() {
        let secret = "s3cret-emitter-name";
        let probes = [
            json!({ "files": files(), "since": secret }),
            json!({ "files": files(), secret.to_string(): "x" }),
            json!({ "files": [{ "emitter": secret, "date": secret }] }),
            json!({ "files": files(), "jqFilter": secret }),
            json!({ "files": files(), "kind": { "nested": secret } }),
        ];
        for probe in probes {
            let err = via_route(probe.clone()).expect_err("probe must be refused");
            assert!(
                !err.contains(secret) && !err.contains("2026-01-01") && !err.contains("ndjson"),
                "error {err:?} leaked caller data for probe {probe}"
            );
        }
    }

    /// Only this op name reaches the handler; a neighbouring name does not.
    #[test]
    fn only_the_exact_op_name_routes_here() {
        let payload = json!({ "files": files() });
        assert_eq!(crate::route("events", &payload), Err("unknown_op"));
        assert_eq!(crate::route("events_query", &payload), Err("unknown_op"));
        assert_eq!(crate::route("query", &payload), Err("unknown_op"));
    }

    // -- MUST-5: option validity does not depend on the data ---------------

    /// An invalid filter is invalid whether or not anything matches. Validating
    /// it lazily per row returned `Ok` for a filter that was never checked.
    #[test]
    fn invalid_filter_is_refused_even_with_zero_matches() {
        // A `kind` that matches no line in either fixture.
        let none = json!({ "files": files(), "kind": "no-such-kind", "jqFilter": "payload.id" });
        assert_eq!(
            query(&none),
            Err("jq_filter_must_start_with_dot"),
            "a filter must be judged on its own terms, not on the row count"
        );
        // Same refusal through the wire route.
        assert_eq!(via_route(none), Err("jq_filter_must_start_with_dot"));
    }

    /// Also with no files at all, and with every row filtered out by role.
    #[test]
    fn invalid_filter_is_refused_on_empty_input() {
        assert_eq!(
            query(&json!({ "jqFilter": "payload.id" })),
            Err("jq_filter_must_start_with_dot")
        );
        assert_eq!(
            query(&json!({ "files": [], "jqFilter": "payload.id" })),
            Err("jq_filter_must_start_with_dot")
        );
        assert_eq!(
            query(&json!({ "files": files(), "role": "nobody", "jqFilter": "payload.id" })),
            Err("jq_filter_must_start_with_dot")
        );
        assert_eq!(
            query(&json!({ "files": files(), "emitter": "nope", "jqFilter": "payload.id" })),
            Err("jq_filter_must_start_with_dot")
        );
    }

    /// Validation must not reject what the JS accepts: the identity forms and
    /// a leading-dot path still work on zero-match input.
    #[test]
    fn valid_filters_still_pass_on_zero_match_input() {
        for expr in [".", "", ".payload.id", ".payload..id", "  .payload.id  "] {
            let out = query(&json!({
                "files": files(), "kind": "no-such-kind", "jqFilter": expr
            }))
            .unwrap_or_else(|e| panic!("filter {expr:?} should be accepted, got {e}"));
            assert_eq!(counts(&out), (6, 0));
        }
    }

    /// The module's own dispatch rejects an op the table never sends it.
    #[test]
    fn module_dispatch_refuses_a_foreign_op() {
        assert_eq!(
            dispatch("nope", &json!({ "files": files() })),
            Err("unsupported_op")
        );
    }
}
