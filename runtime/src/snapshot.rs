//! Opt-in, read-only offline verification of an existing WORK task-store
//! snapshot object.
//!
//! Scope (task 1384, G01 read contract + G09 integrity checks): this module is
//! a *pure* verifier for a snapshot object that some caller already produced
//! and parsed. It reads no paths, opens no store, defines no new schema and
//! writes nothing. It is not a reader, not a writer and not a substitute for
//! verifying the raw store files: a snapshot that verifies here is only
//! internally consistent with what `modules/tasks/store.mjs::snapshot()` is
//! able to emit — it says nothing about the bytes on disk, about files that
//! were never put into the snapshot, or about the legitimacy of its origin.
//!
//! Every check is all-or-nothing: an unsupported or invalid payload yields a
//! stable `&'static str` error and never a partial success value. A verified
//! payload is returned under `data`, byte-for-byte the value that came in
//! (nothing reordered, nothing dropped, nothing added), beside a `checks`
//! report that names exactly which scopes were performed and which were
//! skipped, so a caller can never read "verified" as "fully verified".

#![forbid(unsafe_code)]

use serde_json::{Map, Value};

// ---------------------------------------------------------------- constants
// Mirrored from modules/tasks/store.mjs; no new schema, no new thresholds.
const SOURCES: [&str; 2] = ["current", "legacy"]; // store.mjs:128
const KINDS: [&str; 2] = ["task", "note"]; // store.mjs:129
const STATUSES: [&str; 2] = ["applied", "conflict"]; // store.mjs:130
const MAX_ID_CHARS: usize = 64; // store.mjs:137
const MAX_CHANGE_ID_CHARS: usize = 128; // store.mjs:131
const MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024; // store.mjs:141
const SCHEMA_VERSION: u64 = 1; // store.mjs:1095

const TOP_KEYS: [&str; 8] = [
    "bytes",
    "checkpoint",
    "conflicts",
    "history",
    "records",
    "schemaVersion",
    "slots",
    "sources",
];
const RECORD_KEYS: [&str; 8] = [
    "body", "changeId", "digest", "id", "kind", "revision", "slot", "source",
];
const CONFLICT_KEYS: [&str; 9] = [
    "base", "body", "changeId", "digest", "head", "id", "kind", "slot", "source",
];
const HISTORY_KEYS: [&str; 10] = [
    "base", "changeId", "digest", "head", "id", "kind", "revision", "slot", "source", "status",
];
const RECEIPT_KEYS: [&str; 12] = [
    "base",
    "changeId",
    "digest",
    "duplicate",
    "durable",
    "head",
    "id",
    "kind",
    "revision",
    "slot",
    "source",
    "status",
];

// -------------------------------------------------------------------- sha256
// A dependency-free FIPS 180-4 SHA-256, because the recorded digests are
// `sha256(JSON.stringify(body))` and a verifier that cannot re-derive them can
// only ever check shape. Safe Rust, no allocation per block.

const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

pub(crate) fn sha256(message: &[u8]) -> String {
    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut padded = message.to_vec();
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&(message.len() as u64 * 8).to_be_bytes());

    for block in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (index, word) in block.chunks_exact(4).enumerate() {
            w[index] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for index in 16..64 {
            let s0 = w[index - 15].rotate_right(7)
                ^ w[index - 15].rotate_right(18)
                ^ (w[index - 15] >> 3);
            let s1 = w[index - 2].rotate_right(17)
                ^ w[index - 2].rotate_right(19)
                ^ (w[index - 2] >> 10);
            w[index] = w[index - 16]
                .wrapping_add(s0)
                .wrapping_add(w[index - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for index in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let choose = (e & f) ^ (!e & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(choose)
                .wrapping_add(K[index])
                .wrapping_add(w[index]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let majority = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(majority);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        for (slot, value) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
            *slot = slot.wrapping_add(value);
        }
    }
    state.iter().map(|word| format!("{word:08x}")).collect()
}

// ------------------------------------------------- JSON.stringify equivalence

/// Render `value` exactly as `JSON.stringify` renders the canonical body the
/// store hashed, or `None` when that cannot be guaranteed. Refusing is the
/// whole point: a body this cannot reproduce is reported as *not checked*
/// rather than silently treated as valid or as corrupt.
///
/// Guaranteed cases: null, booleans, strings of BMP scalar values, arrays, and
/// objects whose keys are BMP scalar values — `canonical()` (store.mjs:464)
/// sorts keys by UTF-16 code unit, which equals this map's byte order only
/// while every key stays inside the BMP. Numbers are accepted only in plain
/// safe-integer form, where the stored token and the shortest round-trip
/// rendering that `JSON.stringify` produces cannot differ.
fn stringify(value: &Value, out: &mut String) -> Option<()> {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(_) => {
            natural_or_negative(value)?;
            out.push_str(&value.as_number()?.to_string());
        }
        Value::String(text) => quote(text, out)?,
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                stringify(item, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (index, (key, item)) in map.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                quote(key, out)?;
                out.push(':');
                stringify(item, out)?;
            }
            out.push('}');
        }
    }
    Some(())
}

/// A number token that is certainly rendered back unchanged: an optionally
/// negative safe integer with no exponent, no fraction and no leading zero.
fn natural_or_negative(value: &Value) -> Option<()> {
    let raw = value.as_number()?.to_string();
    let digits = raw.strip_prefix('-').unwrap_or(&raw);
    if digits.is_empty() || (digits.len() > 1 && digits.starts_with('0')) {
        return None;
    }
    if !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let parsed: u64 = digits.parse().ok()?;
    (parsed <= 9_007_199_254_740_991).then_some(())
}

fn quote(text: &str, out: &mut String) -> Option<()> {
    out.push('"');
    for character in text.chars() {
        // Outside the BMP the sort order this module relies on, and the
        // surrogate handling of JSON.stringify, stop being comparable.
        if character as u32 > 0xFFFF {
            return None;
        }
        match character {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            control if (control as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", control as u32))
            }
            plain => out.push(plain),
        }
    }
    out.push('"');
    Some(())
}

/// `Some(true)`/`Some(false)` when the digest could be re-derived and did or
/// did not match; `None` when this body is outside the reproducible domain.
fn digest_matches(body: &Value, digest: &str) -> Option<bool> {
    let mut rendered = String::new();
    stringify(body, &mut rendered)?;
    Some(sha256(rendered.as_bytes()) == digest)
}

// ------------------------------------------------------------------ dispatch

/// The single entry point. `op` selects the verification; `payload` is the
/// already-parsed value. Unknown ops and invalid payloads are errors, never
/// partially successful values.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "snapshot" => verify_snapshot(payload).map(|(report, _)| report),
        "receipt" => verify_receipt(payload),
        _ => Err("snapshot/unsupported-op"),
    }
}

/// The receipt `receiptOf()` (store.mjs:276) returns for one committed change,
/// derived from the verified history row rather than carried in the snapshot.
fn receipt_of(row: &Row) -> Value {
    let mut receipt = Map::new();
    receipt.insert("base".into(), Value::from(row.base));
    receipt.insert("changeId".into(), Value::String(row.change_id.clone()));
    receipt.insert("digest".into(), Value::String(row.digest.clone()));
    receipt.insert("duplicate".into(), Value::Bool(false));
    receipt.insert("durable".into(), Value::Bool(true));
    receipt.insert("head".into(), Value::from(row.head));
    receipt.insert("id".into(), Value::String(row.key.2.clone()));
    receipt.insert("kind".into(), Value::String(row.key.1.clone()));
    receipt.insert(
        "revision".into(),
        row.revision.map(Value::from).unwrap_or(Value::Null),
    );
    receipt.insert("slot".into(), Value::from(row.slot));
    receipt.insert("source".into(), Value::String(row.key.0.clone()));
    receipt.insert("status".into(), Value::String(row.status.clone()));
    debug_assert!(keys_exactly(&receipt, &RECEIPT_KEYS));
    Value::Object(receipt)
}

/// `{ snapshot, changeId }` — the durable idempotence key resolved against a
/// fully verified snapshot, never against an unverified one.
fn verify_receipt(payload: &Value) -> Result<Value, &'static str> {
    let map = object(payload, "receipt/not-an-object")?;
    if !keys_exactly(map, &["changeId", "snapshot"]) {
        return Err("receipt/malformed-request");
    }
    let wanted = string(map, "changeId").ok_or("receipt/malformed-request")?;
    let (_, rows) = verify_snapshot(&map["snapshot"])?;
    let row = rows
        .iter()
        .find(|row| row.change_id == wanted)
        .ok_or("receipt/unknown-change-id")?;
    let mut out = Map::new();
    out.insert("data".into(), receipt_of(row));
    Ok(Value::Object(out))
}

// ------------------------------------------------------------- small helpers

fn object<'a>(
    value: &'a Value,
    error: &'static str,
) -> Result<&'a Map<String, Value>, &'static str> {
    value.as_object().ok_or(error)
}

fn array<'a>(value: &'a Value, error: &'static str) -> Result<&'a Vec<Value>, &'static str> {
    value.as_array().ok_or(error)
}

/// Exactly these keys, no more and no fewer. `expected` must be sorted; a
/// serde_json map without `preserve_order` is already a sorted BTreeMap.
fn keys_exactly(map: &Map<String, Value>, expected: &[&str]) -> bool {
    map.len() == expected.len() && map.keys().zip(expected).all(|(got, want)| got == want)
}

/// `natural()` of store.mjs:160 — a safe, non-negative integer. A fractional or
/// exponent-form token is not a natural number here either.
fn natural(value: &Value) -> Option<u64> {
    let raw = value.as_number()?.to_string();
    if raw.len() > 1 && raw.starts_with('0') {
        return None;
    }
    if !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let parsed: u64 = raw.parse().ok()?;
    // Number.isSafeInteger: |n| <= 2^53 - 1.
    (parsed <= 9_007_199_254_740_991).then_some(parsed)
}

fn string<'a>(map: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    map.get(key)?.as_str()
}

fn member(set: &[&str], value: Option<&str>) -> bool {
    value.is_some_and(|got| set.contains(&got))
}

/// `SHA256` of store.mjs:138 — 64 lowercase hex characters.
fn sha256_hex(value: Option<&str>) -> bool {
    value.is_some_and(|text| {
        text.len() == 64
            && text
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// `CHANGE_ID` of store.mjs:131.
fn change_id(value: Option<&str>) -> bool {
    let Some(text) = value else { return false };
    if text.is_empty() || text.len() > MAX_CHANGE_ID_CHARS {
        return false;
    }
    let head = text.as_bytes()[0];
    if !(head.is_ascii_alphanumeric()) {
        return false;
    }
    text.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

/// `NUMERIC_ID` of store.mjs:133 — up to four dot-joined segments, each either
/// `0` or a leading-digit run of at most 16 digits.
fn numeric_id(text: &str) -> bool {
    let segments: Vec<&str> = text.split('.').collect();
    if segments.is_empty() || segments.len() > 4 {
        return false;
    }
    segments.iter().all(|segment| {
        let bytes = segment.as_bytes();
        match bytes.len() {
            0 => false,
            1 => bytes[0].is_ascii_digit(),
            n if n <= 16 => bytes[0] != b'0' && bytes.iter().all(|b| b.is_ascii_digit()),
            _ => false,
        }
    })
}

/// `SLUG_ID` of store.mjs:135 — lowercase `[a-z0-9]` segments joined by single
/// hyphens, containing at least one letter.
fn slug_id(text: &str) -> bool {
    if !text.bytes().any(|b| b.is_ascii_lowercase()) {
        return false;
    }
    !text.is_empty()
        && text.split('-').all(|segment| {
            !segment.is_empty()
                && segment
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}

/// `canonicalId()` of store.mjs:175 — true only for an id already stored in
/// canonical form. A snapshot never carries the `#12` display sugar.
fn canonical_id(value: Option<&str>) -> bool {
    value.is_some_and(|text| {
        !text.is_empty() && text.len() <= MAX_ID_CHARS && (numeric_id(text) || slug_id(text))
    })
}

/// `compareIds()` of store.mjs:1054 — queue numbers first, segment by segment,
/// then slug ids by code unit. A missing segment compares as -1.
fn compare_ids(left: &str, right: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let (ln, rn) = (numeric_id(left), numeric_id(right));
    if ln != rn {
        return if ln {
            Ordering::Less
        } else {
            Ordering::Greater
        };
    }
    if !ln {
        // Both are slugs: ASCII only, so byte order is code-unit order.
        return left.cmp(right);
    }
    let a: Vec<i128> = left.split('.').map(|s| s.parse().unwrap_or(-1)).collect();
    let b: Vec<i128> = right.split('.').map(|s| s.parse().unwrap_or(-1)).collect();
    for index in 0..a.len().max(b.len()) {
        let delta = a.get(index).copied().unwrap_or(-1) - b.get(index).copied().unwrap_or(-1);
        if delta != 0 {
            return delta.cmp(&0);
        }
    }
    Ordering::Equal
}

/// `compareRecords()` of store.mjs:1069.
fn compare_records(a: (&str, &str, &str), b: (&str, &str, &str)) -> std::cmp::Ordering {
    let index = |set: &[&str], value: &str| set.iter().position(|item| *item == value).unwrap_or(0);
    index(&SOURCES, a.0)
        .cmp(&index(&SOURCES, b.0))
        .then_with(|| index(&KINDS, a.1).cmp(&index(&KINDS, b.1)))
        .then_with(|| compare_ids(a.2, b.2))
}

/// The `(source, kind, id)` record key of store.mjs:274.
fn record_key(map: &Map<String, Value>) -> Option<(String, String, String)> {
    Some((
        string(map, "source")?.to_owned(),
        string(map, "kind")?.to_owned(),
        string(map, "id")?.to_owned(),
    ))
}

/// A body as the store admits one: a plain JSON object, never an array.
fn plain_body(value: Option<&Value>) -> bool {
    value.is_some_and(Value::is_object)
}

// ----------------------------------------------------------------- the ledger

/// One replayed history row, reduced to what later cross-checks need.
struct Row {
    slot: u64,
    change_id: String,
    status: String,
    key: (String, String, String),
    base: u64,
    head: u64,
    revision: Option<u64>,
    digest: String,
}

/// Identity rules of `validateIdentity()` (store.mjs:392), applied to one
/// history row of a snapshot.
fn read_row(value: &Value) -> Result<Row, &'static str> {
    let map = object(value, "snapshot/history-row-not-an-object")?;
    if !keys_exactly(map, &HISTORY_KEYS) {
        return Err("snapshot/history-row-malformed");
    }
    if !change_id(string(map, "changeId")) {
        return Err("snapshot/history-row-invalid-change-id");
    }
    if !member(&SOURCES, string(map, "source")) || !member(&KINDS, string(map, "kind")) {
        return Err("snapshot/history-row-unknown-namespace");
    }
    if !canonical_id(string(map, "id")) {
        return Err("snapshot/history-row-invalid-id");
    }
    if !member(&STATUSES, string(map, "status")) {
        return Err("snapshot/history-row-unknown-status");
    }
    if !sha256_hex(string(map, "digest")) {
        return Err("snapshot/history-row-invalid-digest");
    }
    let slot = natural(&map["slot"]).ok_or("snapshot/history-row-invalid-slot")?;
    let base = natural(&map["base"]).ok_or("snapshot/history-row-invalid-base")?;
    let head = natural(&map["head"]).ok_or("snapshot/history-row-invalid-base")?;
    let status = string(map, "status").unwrap_or_default().to_owned();
    // store.mjs:398 — a conflict has no revision, an applied row has base + 1.
    let revision = match (status.as_str(), &map["revision"]) {
        ("conflict", Value::Null) => None,
        ("conflict", _) => return Err("snapshot/history-row-inconsistent-revision"),
        (_, value) => {
            let revision = natural(value).ok_or("snapshot/history-row-inconsistent-revision")?;
            if revision != base + 1 {
                return Err("snapshot/history-row-inconsistent-revision");
            }
            Some(revision)
        }
    };
    Ok(Row {
        slot,
        change_id: string(map, "changeId").unwrap_or_default().to_owned(),
        status,
        key: record_key(map).ok_or("snapshot/history-row-malformed")?,
        base,
        head,
        revision,
        digest: string(map, "digest").unwrap_or_default().to_owned(),
    })
}

// ------------------------------------------------------------------ verifier

fn verify_snapshot(payload: &Value) -> Result<(Value, Vec<Row>), &'static str> {
    let top = object(payload, "snapshot/not-an-object")?;
    if !keys_exactly(top, &TOP_KEYS) {
        return Err("snapshot/top-level-malformed");
    }
    if natural(&top["schemaVersion"]) != Some(SCHEMA_VERSION) {
        return Err("snapshot/unsupported-schema-version");
    }
    let slots = natural(&top["slots"]).ok_or("snapshot/invalid-slot-count")?;
    let bytes = natural(&top["bytes"]).ok_or("snapshot/invalid-byte-total")?;
    if bytes > MAX_TOTAL_BYTES {
        return Err("snapshot/byte-total-above-source-limit");
    }
    let sources = array(&top["sources"], "snapshot/invalid-sources")?;
    if sources.len() != SOURCES.len()
        || !sources
            .iter()
            .zip(SOURCES)
            .all(|(got, want)| got.as_str() == Some(want))
    {
        return Err("snapshot/invalid-sources");
    }
    let checkpoint = match &top["checkpoint"] {
        Value::Null => None,
        value => Some(natural(value).ok_or("snapshot/invalid-checkpoint")?),
    };

    let history = array(&top["history"], "snapshot/history-not-an-array")?;
    // `slots` is `state.next - 1` (store.mjs:1096) and `history` is every
    // replayed slot, so the two must agree exactly. This is what catches a
    // tail that was dropped after the fact: the rows that remain can be
    // perfectly consistent among themselves, and only the counter still
    // remembers the change that is gone.
    if slots != history.len() as u64 {
        return Err("snapshot/slot-count-does-not-cover-the-history");
    }
    // A checkpoint is reported as null, never 0, and compact() always leaves
    // the newest slot stored individually (store.mjs:76, :1095), so a
    // checkpoint names a slot strictly below the last one.
    if checkpoint.is_some_and(|through| through == 0 || through >= slots) {
        return Err("snapshot/checkpoint-out-of-range");
    }
    let records = array(&top["records"], "snapshot/records-not-an-array")?;
    let conflicts = array(&top["conflicts"], "snapshot/conflicts-not-an-array")?;

    // --- ledger replay: dense ascending slots, unique changeIds, live heads.
    let mut rows: Vec<Row> = Vec::with_capacity(history.len());
    let mut change_ids: Vec<String> = Vec::with_capacity(history.len());
    // One entry per distinct (source, kind, id): its key and the index of the
    // history row that is currently its head, in first-seen order.
    let mut keys: Vec<((String, String, String), Option<usize>)> = Vec::new();
    for (index, value) in history.iter().enumerate() {
        let row = read_row(value)?;
        if row.slot != index as u64 + 1 {
            return Err("snapshot/history-out-of-sequence");
        }
        if change_ids.contains(&row.change_id) {
            return Err("snapshot/duplicate-change-id");
        }
        let at = match keys.iter().position(|(key, _)| *key == row.key) {
            Some(at) => at,
            None => {
                keys.push((row.key.clone(), None));
                keys.len() - 1
            }
        };
        let live = keys[at]
            .1
            .map_or(0, |head| rows[head].revision.unwrap_or(0));
        if row.head != live {
            return Err("snapshot/history-disagrees-with-replayed-head");
        }
        if row.status == "applied" {
            if row.base != live {
                return Err("snapshot/history-applies-to-a-stale-base");
            }
            keys[at].1 = Some(index);
        }
        change_ids.push(row.change_id.clone());
        rows.push(row);
    }

    // --- records are exactly the heads that replay produced, in record order.
    let live: Vec<usize> = keys.iter().filter_map(|(_, head)| *head).collect();
    if records.len() != live.len() {
        return Err("snapshot/records-do-not-match-the-replayed-heads");
    }
    let mut hashed: u64 = 0;
    let mut skipped: u64 = 0;
    let mut previous: Option<(String, String, String)> = None;
    for record in records {
        let map = object(record, "snapshot/record-not-an-object")?;
        if !keys_exactly(map, &RECORD_KEYS) {
            return Err("snapshot/record-malformed");
        }
        let key = record_key(map).ok_or("snapshot/record-malformed")?;
        let row = live
            .iter()
            .map(|at| &rows[*at])
            .find(|row| row.key == key)
            .ok_or("snapshot/record-is-not-in-its-ledger")?;
        if Some(natural(&map["slot"])) != Some(Some(row.slot))
            || string(map, "changeId") != Some(row.change_id.as_str())
            || natural(&map["revision"]) != row.revision
            || string(map, "digest") != Some(row.digest.as_str())
        {
            return Err("snapshot/record-does-not-match-its-ledger");
        }
        if !plain_body(map.get("body")) {
            return Err("snapshot/record-body-is-not-an-object");
        }
        match digest_matches(&map["body"], &row.digest) {
            Some(true) => hashed += 1,
            Some(false) => return Err("snapshot/record-body-does-not-match-its-digest"),
            None => skipped += 1,
        }
        if let Some(before) = &previous {
            let order =
                compare_records((&before.0, &before.1, &before.2), (&key.0, &key.1, &key.2));
            if order != std::cmp::Ordering::Less {
                return Err("snapshot/records-are-out-of-order");
            }
        }
        previous = Some(key);
    }

    // --- conflicts are exactly the conflict rows of the ledger, in slot order.
    let rejected: Vec<&Row> = rows.iter().filter(|row| row.status == "conflict").collect();
    if conflicts.len() != rejected.len() {
        return Err("snapshot/conflicts-do-not-match-the-ledger");
    }
    for (conflict, row) in conflicts.iter().zip(&rejected) {
        let map = object(conflict, "snapshot/conflict-not-an-object")?;
        if !keys_exactly(map, &CONFLICT_KEYS) {
            return Err("snapshot/conflict-malformed");
        }
        if record_key(map).as_ref() != Some(&row.key)
            || natural(&map["slot"]) != Some(row.slot)
            || string(map, "changeId") != Some(row.change_id.as_str())
            || natural(&map["base"]) != Some(row.base)
            || natural(&map["head"]) != Some(row.head)
            || string(map, "digest") != Some(row.digest.as_str())
        {
            return Err("snapshot/conflict-does-not-match-its-ledger");
        }
        if !plain_body(map.get("body")) {
            return Err("snapshot/conflict-body-is-not-an-object");
        }
        match digest_matches(&map["body"], &row.digest) {
            Some(true) => hashed += 1,
            Some(false) => return Err("snapshot/conflict-body-does-not-match-its-digest"),
            None => skipped += 1,
        }
    }

    let mut report = Map::new();
    report.insert("op".into(), Value::String("snapshot".into()));
    report.insert("schemaVersion".into(), Value::from(SCHEMA_VERSION));
    report.insert("slots".into(), Value::from(slots));
    report.insert(
        "checkpoint".into(),
        checkpoint.map(Value::from).unwrap_or(Value::Null),
    );
    report.insert("history".into(), Value::from(history.len()));
    report.insert("records".into(), Value::from(records.len()));
    report.insert("conflicts".into(), Value::from(conflicts.len()));
    // Every committed change resolves to exactly one derivable receipt.
    report.insert("receipts".into(), Value::from(rows.len()));
    let mut digests = Map::new();
    digests.insert("verified".into(), Value::from(hashed));
    digests.insert("skipped".into(), Value::from(skipped));
    report.insert("bodyDigests".into(), Value::Object(digests));

    let mut out = Map::new();
    out.insert("data".into(), payload.clone());
    out.insert("checks".into(), Value::Object(report));
    Ok((Value::Object(out), rows))
}

#[cfg(test)]
mod tests {
    use super::*;

    const DENSE: &str = include_str!("../fixtures/dense.json");
    const EMPTY: &str = include_str!("../fixtures/empty.json");

    fn parse(text: &str) -> Value {
        serde_json::from_str(text).expect("fixture parses")
    }

    #[test]
    fn accepts_the_js_derived_dense_snapshot() {
        let payload = parse(DENSE);
        let out = dispatch("snapshot", &payload).expect("dense snapshot verifies");
        assert_eq!(out["data"], payload, "data is returned unchanged");
    }

    #[test]
    fn accepts_the_js_derived_empty_snapshot() {
        let payload = parse(EMPTY);
        let out = dispatch("snapshot", &payload).expect("empty snapshot verifies");
        assert_eq!(out["data"], payload);
    }

    const COMPACTED: &str = include_str!("../fixtures/compacted.json");

    #[test]
    fn accepts_the_js_derived_compacted_snapshot() {
        let payload = parse(COMPACTED);
        let out = dispatch("snapshot", &payload).expect("compacted snapshot verifies");
        assert_eq!(out["checks"]["checkpoint"], Value::from(5u64));
        assert_eq!(out["checks"]["slots"], Value::from(7u64));
    }

    /// A tail that was dropped after the fact leaves the rest internally
    /// consistent; only the store's own slot counter still remembers it.
    #[test]
    fn rejects_silent_tail_truncation() {
        let mut payload = parse(DENSE);
        payload["slots"] = Value::from(7u64);
        assert_eq!(
            dispatch("snapshot", &payload),
            Err("snapshot/slot-count-does-not-cover-the-history")
        );
    }

    #[test]
    fn rejects_a_checkpoint_that_covers_its_whole_history() {
        // compact() always leaves the newest change slot stored individually
        // (store.mjs:76), so a checkpoint never reaches the last slot.
        let mut payload = parse(COMPACTED);
        payload["checkpoint"] = Value::from(7u64);
        assert_eq!(
            dispatch("snapshot", &payload),
            Err("snapshot/checkpoint-out-of-range")
        );
    }

    #[test]
    fn rejects_a_checkpoint_of_zero() {
        // store.mjs:1095 reports `null`, never 0, for an uncompacted store.
        let mut payload = parse(DENSE);
        payload["checkpoint"] = Value::from(0u64);
        assert_eq!(
            dispatch("snapshot", &payload),
            Err("snapshot/checkpoint-out-of-range")
        );
    }

    const RECEIPT: &str = include_str!("../fixtures/receipt-conflict.json");

    /// The digest the store records is `sha256(JSON.stringify(canonicalBody))`
    /// (store.mjs:154, :592). Re-deriving it is the one check that notices a
    /// body that was edited after the fact.
    #[test]
    fn rejects_a_record_body_that_does_not_match_its_digest() {
        let mut payload = parse(DENSE);
        payload["records"][0]["body"]["status"] = Value::from("done");
        assert_eq!(
            dispatch("snapshot", &payload),
            Err("snapshot/record-body-does-not-match-its-digest")
        );
    }

    #[test]
    fn rejects_a_conflict_body_that_does_not_match_its_digest() {
        let mut payload = parse(DENSE);
        payload["conflicts"][0]["body"]["note"] = Value::from("rewritten");
        assert_eq!(
            dispatch("snapshot", &payload),
            Err("snapshot/conflict-body-does-not-match-its-digest")
        );
    }

    #[test]
    fn reports_how_many_bodies_it_actually_hashed() {
        let out = dispatch("snapshot", &parse(DENSE)).expect("verifies");
        // Four live records and one conflict copy carry a body.
        assert_eq!(out["checks"]["bodyDigests"]["verified"], Value::from(5u64));
        assert_eq!(out["checks"]["bodyDigests"]["skipped"], Value::from(0u64));
    }

    /// A body the verifier cannot re-render exactly as `JSON.stringify` would
    /// is reported as skipped, never as verified.
    #[test]
    fn skips_rather_than_claims_a_digest_it_cannot_reproduce() {
        let mut payload = parse(DENSE);
        let body = serde_json::json!({ "weight": 1.50 });
        payload["records"][0]["body"] = body;
        let out = dispatch("snapshot", &payload).expect("verifies with a reduced scope");
        assert_eq!(out["checks"]["bodyDigests"]["verified"], Value::from(4u64));
        assert_eq!(out["checks"]["bodyDigests"]["skipped"], Value::from(1u64));
    }

    /// Cross-language characterization: the receipt this module derives from a
    /// history row is the receipt the JS store actually returned for it.
    #[test]
    fn derives_the_receipt_the_js_store_returned() {
        let payload = parse(DENSE);
        let out = dispatch("snapshot", &payload).expect("verifies");
        assert_eq!(out["checks"]["receipts"], Value::from(6u64));
        let derived = dispatch(
            "receipt",
            &serde_json::json!({
                "snapshot": payload,
                "changeId": "ch-0005",
            }),
        )
        .expect("receipt resolves");
        assert_eq!(derived["data"], parse(RECEIPT));
    }

    #[test]
    fn refuses_a_receipt_for_an_unknown_change_id() {
        let payload = parse(DENSE);
        assert_eq!(
            dispatch(
                "receipt",
                &serde_json::json!({
                    "snapshot": payload,
                    "changeId": "ch-9999",
                })
            ),
            Err("receipt/unknown-change-id")
        );
    }

    // --- G01: identifiers, namespaces, order, no merging of the two sources.

    #[test]
    fn keeps_current_and_legacy_apart() {
        // current #12 and legacy #12 are two records, never one.
        let payload = parse(DENSE);
        let keys: Vec<(&str, &str)> = payload["records"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (r["source"].as_str().unwrap(), r["id"].as_str().unwrap()))
            .collect();
        assert!(keys.contains(&("current", "12")) && keys.contains(&("legacy", "12")));
        // Folding legacy #12 into the current namespace does not produce a
        // second current record: it collides with the head current #12 that
        // replay already produced, under a different slot and changeId.
        let mut forged = payload.clone();
        forged["records"][3]["source"] = Value::from("current");
        assert_eq!(
            dispatch("snapshot", &forged),
            Err("snapshot/record-does-not-match-its-ledger")
        );
    }

    #[test]
    fn rejects_a_record_that_is_not_the_replayed_head() {
        let mut payload = parse(DENSE);
        // Point current/task/12 back at the superseded slot 1.
        payload["records"][0]["slot"] = Value::from(1u64);
        payload["records"][0]["changeId"] = Value::from("ch-0001");
        payload["records"][0]["revision"] = Value::from(1u64);
        assert_eq!(
            dispatch("snapshot", &payload),
            Err("snapshot/record-does-not-match-its-ledger")
        );
    }

    #[test]
    fn rejects_records_in_the_wrong_order() {
        let mut payload = parse(DENSE);
        let records = payload["records"].as_array_mut().unwrap();
        records.swap(0, 1);
        assert_eq!(
            dispatch("snapshot", &payload),
            Err("snapshot/records-are-out-of-order")
        );
    }

    #[test]
    fn rejects_a_non_canonical_id() {
        for forged in ["#12", "0012", "Abc", "a--b", "-a", "12 "] {
            let mut payload = parse(DENSE);
            payload["history"][5]["id"] = Value::from(forged);
            assert_eq!(
                dispatch("snapshot", &payload),
                Err("snapshot/history-row-invalid-id"),
                "{forged} must be refused, not repaired"
            );
        }
    }

    #[test]
    fn rejects_a_duplicate_change_id() {
        let mut payload = parse(DENSE);
        payload["history"][1]["changeId"] = Value::from("ch-0001");
        assert_eq!(
            dispatch("snapshot", &payload),
            Err("snapshot/duplicate-change-id")
        );
    }

    #[test]
    fn rejects_a_gap_in_the_history() {
        let mut payload = parse(DENSE);
        let history = payload["history"].as_array_mut().unwrap();
        history.remove(2);
        payload["slots"] = Value::from(5u64);
        assert_eq!(
            dispatch("snapshot", &payload),
            Err("snapshot/history-out-of-sequence")
        );
    }

    #[test]
    fn rejects_a_dropped_conflict_copy() {
        let mut payload = parse(DENSE);
        payload["conflicts"] = Value::Array(vec![]);
        assert_eq!(
            dispatch("snapshot", &payload),
            Err("snapshot/conflicts-do-not-match-the-ledger")
        );
    }

    #[test]
    fn rejects_a_row_that_applies_to_a_stale_base() {
        let mut payload = parse(DENSE);
        payload["history"][4]["status"] = Value::from("applied");
        payload["history"][4]["revision"] = Value::from(2u64);
        assert_eq!(
            dispatch("snapshot", &payload),
            Err("snapshot/history-applies-to-a-stale-base")
        );
    }

    #[test]
    fn rejects_a_conflict_row_that_carries_a_revision() {
        let mut payload = parse(DENSE);
        payload["history"][4]["revision"] = Value::from(3u64);
        assert_eq!(
            dispatch("snapshot", &payload),
            Err("snapshot/history-row-inconsistent-revision")
        );
    }

    // --- G09: unsupported format vs. damaged data are different errors.

    #[test]
    fn separates_an_unsupported_version_from_damaged_data() {
        let mut newer = parse(DENSE);
        newer["schemaVersion"] = Value::from(2u64);
        assert_eq!(
            dispatch("snapshot", &newer),
            Err("snapshot/unsupported-schema-version")
        );
        let mut damaged = parse(DENSE);
        damaged["history"][0]["digest"] = Value::from("not-a-digest");
        assert_eq!(
            dispatch("snapshot", &damaged),
            Err("snapshot/history-row-invalid-digest")
        );
    }

    #[test]
    fn rejects_an_unknown_top_level_field() {
        let mut payload = parse(DENSE);
        payload["verified"] = Value::Bool(true);
        assert_eq!(
            dispatch("snapshot", &payload),
            Err("snapshot/top-level-malformed")
        );
        let mut missing = parse(DENSE);
        missing.as_object_mut().unwrap().remove("bytes");
        assert_eq!(
            dispatch("snapshot", &missing),
            Err("snapshot/top-level-malformed")
        );
    }

    #[test]
    fn applies_the_source_byte_limit_and_no_new_threshold() {
        let mut inside = parse(DENSE);
        inside["bytes"] = Value::from(64u64 * 1024 * 1024);
        assert!(
            dispatch("snapshot", &inside).is_ok(),
            "the limit itself is inside"
        );
        let mut outside = parse(DENSE);
        outside["bytes"] = Value::from(64u64 * 1024 * 1024 + 1);
        assert_eq!(
            dispatch("snapshot", &outside),
            Err("snapshot/byte-total-above-source-limit")
        );
    }

    #[test]
    fn does_not_convert_an_unsafe_integer_body_value_lossily() {
        let mut payload = parse(DENSE);
        payload["records"][0]["body"] =
            serde_json::from_str("{\"count\":9007199254740993}").unwrap();
        let out = dispatch("snapshot", &payload).expect("verifies with a reduced scope");
        assert_eq!(out["checks"]["bodyDigests"]["skipped"], Value::from(1u64));
        assert_eq!(out["checks"]["bodyDigests"]["verified"], Value::from(4u64));
    }

    #[test]
    fn rejects_a_payload_that_is_not_a_snapshot_object() {
        assert_eq!(
            dispatch("snapshot", &Value::Array(vec![])),
            Err("snapshot/not-an-object")
        );
        assert_eq!(
            dispatch("snapshot", &Value::Null),
            Err("snapshot/not-an-object")
        );
    }

    /// No partial success: every damaged variant is an error value, and no
    /// damaged variant ever yields a `data`/`checks` pair.
    #[test]
    fn never_reports_a_partial_success() {
        let mut variants: Vec<Value> = Vec::new();
        for mutate in [0usize, 1, 2, 3] {
            let mut payload = parse(DENSE);
            match mutate {
                0 => payload["slots"] = Value::from(99u64),
                1 => payload["records"][0]["digest"] = Value::from("0".repeat(64)),
                2 => {
                    payload["history"].as_array_mut().unwrap().pop();
                }
                _ => payload["sources"] = Value::Array(vec![Value::from("current")]),
            }
            variants.push(payload);
        }
        for variant in variants {
            assert!(
                dispatch("snapshot", &variant).is_err(),
                "a damaged snapshot must not verify"
            );
        }
    }

    /// The empty store is an empty snapshot, not an invented one.
    #[test]
    fn invents_nothing_for_an_empty_store() {
        let out = dispatch("snapshot", &parse(EMPTY)).expect("verifies");
        assert_eq!(out["checks"]["slots"], Value::from(0u64));
        assert_eq!(out["checks"]["records"], Value::from(0u64));
        assert_eq!(out["checks"]["conflicts"], Value::from(0u64));
        assert_eq!(out["checks"]["receipts"], Value::from(0u64));
        assert_eq!(out["checks"]["checkpoint"], Value::Null);
    }

    /// G01 compaction invariant, measured on the two real JS fixtures: the
    /// same logical state read densely and read behind a checkpoint reports
    /// the same records, conflicts and history; only physical totals differ.
    #[test]
    fn a_compacted_store_reports_the_same_logical_state() {
        const TAIL: &str = include_str!("../fixtures/dense-tail.json");
        let dense = parse(TAIL);
        let compacted = parse(COMPACTED);
        dispatch("snapshot", &dense).expect("dense verifies");
        dispatch("snapshot", &compacted).expect("compacted verifies");
        for field in ["records", "conflicts", "history", "slots"] {
            assert_eq!(dense[field], compacted[field], "{field} must agree");
        }
        assert_eq!(dense["checkpoint"], Value::Null);
        assert_eq!(compacted["checkpoint"], Value::from(5u64));
        assert_ne!(dense["bytes"], compacted["bytes"]);
    }

    #[test]
    fn returns_the_payload_without_reordering_or_dropping_anything() {
        for text in [DENSE, COMPACTED, EMPTY] {
            let payload = parse(text);
            let out = dispatch("snapshot", &payload).expect("verifies");
            assert_eq!(out["data"], payload);
            assert_eq!(
                serde_json::to_string(&out["data"]).unwrap(),
                serde_json::to_string(&payload).unwrap()
            );
        }
    }

    #[test]
    fn hashes_the_way_the_store_does() {
        // store.mjs:154 digests the exact JSON.stringify output.
        assert_eq!(
            sha256(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256(b"{}"),
            "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"
        );
    }

    #[test]
    fn rejects_an_unsupported_op() {
        assert_eq!(
            dispatch("restore", &parse(EMPTY)),
            Err("snapshot/unsupported-op")
        );
    }
}
