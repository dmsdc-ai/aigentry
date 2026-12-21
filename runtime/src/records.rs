//! C02 — the record-store decision, as a pure kernel.
//!
//! Scope (task 1384, P2 contract layer): given facts an adapter has already
//! read out of one approved store, and one change a caller wants to put into
//! it, this module decides what may happen and returns a typed verdict. It
//! performs **no I/O**: it opens nothing, reads no path, writes nothing,
//! reconstructs no body and holds no state between calls. The operating
//! writer remains `modules/tasks/store.mjs` until G05 — a verdict here is a
//! decision *about* a write, never the write.
//!
//! What a verdict means, and only this: the facts the adapter supplied, taken
//! at face value, admit exactly this outcome. The kernel cannot tell whether
//! those facts were read from the store the caller meant, whether they were
//! still true a moment later, or whether anything was actually published. It
//! defines no new schema: every field name, status and limit below is
//! mirrored from `modules/tasks/store.mjs` and cited there.
//!
//! The two halves are kept apart on purpose (C02 "원장 조회와 본문 재구성을
//! 분리"): [`Ledger`] answers lookups over the facts and knows nothing about
//! requests, and [`decide`] applies the C02 order to a request and knows
//! nothing about how the facts were obtained. Bodies never enter either one —
//! a body is represented solely by the digest its reader already computed, so
//! reconstruction stays entirely outside this module.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

// ---------------------------------------------------------------- constants
// Mirrored from modules/tasks/store.mjs; no new schema, no new thresholds.
const SOURCES: [&str; 2] = ["current", "legacy"]; // store.mjs:128
const KINDS: [&str; 2] = ["task", "note"]; // store.mjs:129
const MAX_ID_CHARS: usize = 64; // store.mjs:137
const MAX_CHANGE_ID_CHARS: usize = 128; // store.mjs:131

/// The record key, and the whole of it: `(source, kind, id)` — store.mjs:274.
/// Two records with the same `id` under different sources or kinds are
/// different records and share no revision line.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Key {
    pub source: String,
    pub kind: String,
    pub id: String,
}

/// What the caller wants written. `digest` is the body digest its reader
/// already computed; the body itself never reaches this module.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Change {
    pub key: Key,
    pub change_id: String,
    pub base: u64,
    pub digest: String,
}

impl Change {
    /// The duplicate-detection fingerprint — store.mjs:293, byte for byte the
    /// same input list in the same order, so a value computed here and one
    /// computed there are comparable.
    pub fn fingerprint(&self) -> String {
        let listed = json!([
            self.key.source,
            self.key.kind,
            self.key.id,
            self.base,
            self.digest
        ]);
        crate::snapshot::sha256(listed.to_string().as_bytes())
    }
}

/// One change the store has already committed, as the ledger reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Committed {
    pub key: Key,
    pub change_id: String,
    pub fingerprint: String,
    pub base: u64,
    pub head: u64,
    pub revision: Option<u64>,
    pub slot: u64,
    pub digest: String,
    /// `"applied"` or `"conflict"` — store.mjs:130.
    pub status: String,
}

/// The current revision of one live record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Live {
    pub revision: u64,
    pub slot: u64,
}

/// What the store reported about the snapshot these facts were read from.
///
/// Three distinct values, because "we did not look" and "we looked and it did
/// not hold" are different situations and only one of them is a defect. This
/// is an **observation the adapter must obtain**, never an assertion it is
/// entitled to make: `NotObserved` is the honest value when nothing checked.
///
/// Only `Verified` admits a verdict that writes, and only `Verified` makes the
/// ledger trustworthy enough to read an absence from. The other two are the
/// REC04 state: a publish may or may not have landed and these facts cannot
/// say which.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Durability {
    /// The store reported this snapshot and it passed verification.
    Verified,
    /// Verification ran and the snapshot did not hold.
    NotVerified,
    /// No verification was performed, or the store could not report the
    /// snapshot at all.
    NotObserved,
}

impl Durability {
    /// The wire name, so a verdict can say what was observed rather than
    /// leaving the caller to assume it.
    pub fn as_str(self) -> &'static str {
        match self {
            Durability::Verified => "verified",
            Durability::NotVerified => "not-verified",
            Durability::NotObserved => "not-observed",
        }
    }
}

/// Everything the kernel is allowed to know about one store, supplied by the
/// adapter that read it. Nothing here is fetched.
#[derive(Debug, Clone)]
pub struct Facts {
    pub durability: Durability,
    pub next_slot: u64,
    pub live: BTreeMap<Key, Live>,
    pub committed: Vec<Committed>,
    /// Record keys that already carry a preserved conflict copy.
    pub conflicted: Vec<Key>,
}

/// Ledger lookup, and nothing else.
///
/// This half answers questions *about the facts*. It never sees an intent, a
/// verdict or a request, and it reconstructs nothing: the only body-shaped
/// value it touches is a digest string that arrived as a fact.
pub struct Ledger<'a>(&'a Facts);

impl<'a> Ledger<'a> {
    pub fn over(facts: &'a Facts) -> Self {
        Ledger(facts)
    }

    /// The committed change carrying this `changeId`, if the ledger has one.
    /// store.mjs keeps `changeId` unique across slots (CH-CORRUPT-06), so at
    /// most one row can match; a facts set that breaks that is reported by
    /// [`Ledger::duplicate_change_ids`] rather than silently resolved.
    pub fn by_change_id(&self, change_id: &str) -> Option<&'a Committed> {
        self.0
            .committed
            .iter()
            .find(|row| row.change_id == change_id)
    }

    /// Any `changeId` the supplied facts list more than once.
    pub fn duplicate_change_ids(&self) -> Option<&'a str> {
        let mut seen: Vec<&str> = Vec::new();
        for row in &self.0.committed {
            if seen.contains(&row.change_id.as_str()) {
                return Some(&row.change_id);
            }
            seen.push(&row.change_id);
        }
        None
    }

    /// The revision a change must declare as its `base` to apply to this
    /// record. An unknown record is at 0 — store.mjs:762 `previous?.revision ?? 0`.
    pub fn head(&self, key: &Key) -> u64 {
        self.0.live.get(key).map(|live| live.revision).unwrap_or(0)
    }

    /// The live slot of this record, if it has one.
    pub fn slot(&self, key: &Key) -> Option<u64> {
        self.0.live.get(key).map(|live| live.slot)
    }

    /// Whether this record already carries a preserved conflict copy.
    pub fn conflicted(&self, key: &Key) -> bool {
        self.0.conflicted.contains(key)
    }

    /// How many conflict copies the facts hold for this record, so a caller
    /// can assert that a refusal added none.
    pub fn conflict_copies(&self, key: &Key) -> usize {
        self.0.conflicted.iter().filter(|held| *held == key).count()
    }
}

// ----------------------------------------------------------------- verdicts

/// Why a request was refused. Each variant is a distinct, stable category;
/// none of them is reachable together with a write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reason {
    /// A field is absent, of the wrong type, or outside a store.mjs limit.
    Malformed(&'static str),
    /// The same `changeId` arrived again carrying different content. The
    /// committed change stands; store.mjs:753 refuses this outright.
    ContentCollision { committed: String, offered: String },
    /// The facts cannot be relied on to decide a fresh write at all, and
    /// this is what the store reported about them.
    FactsNotDurable { durability: Durability },
    /// The supplied facts list one `changeId` twice.
    LedgerAmbiguous { change_id: String },
    /// A resume was asked for, but this `changeId` was never published and
    /// the facts are durable enough to say so — there is nothing to resume.
    NothingPublished,
}

/// What the adapter may publish, when anything may be. `None` on every verdict
/// that writes nothing, which is what makes "additional writes 0" checkable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Publish {
    pub slot: u64,
    /// `"applied"` or `"conflict"` — store.mjs:130.
    pub status: String,
}

/// The receipt C02 returns, with exactly the twelve fields `receiptOf()`
/// emits (store.mjs:276). Built from facts, never read from a file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Receipt {
    pub key: Key,
    pub change_id: String,
    pub base: u64,
    pub head: u64,
    pub revision: Option<u64>,
    pub slot: u64,
    pub digest: String,
    pub status: String,
    pub durable: bool,
    pub duplicate: bool,
}

/// The typed result of one decision.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    /// A new change at the record's current head. The receipt is the one the
    /// adapter must return *after* publishing what `publish` names.
    Applied { receipt: Receipt, publish: Publish },
    /// This exact change is already committed. Nothing more is written.
    Duplicate { receipt: Receipt },
    /// A stale base: the refused body is kept as a conflict copy of its own,
    /// and the committed record is untouched.
    ConflictPreserved { receipt: Receipt, publish: Publish },
    /// Nothing may happen, for this reason.
    Refused { reason: Reason },
    /// REC04: a publish may have landed and the facts cannot say. The caller
    /// must re-read and ask again; it must not write.
    UnconfirmedAfterPublish { change_id: String },
}

/// Why the caller is asking. The two are separate requests, never inferred:
/// a resume is a claim that a publish was attempted and its answer lost, and
/// a fresh request is a claim that none was.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Intent {
    Fresh,
    ResumeAfterLostResponse,
}

/// The C02 order, applied to one request: validate → duplicate lookup → base
/// compare → apply or preserve a conflict. Durability is checked before any
/// verdict that writes, never after.
pub fn decide(facts: &Facts, change: &Change, intent: Intent) -> Verdict {
    let refuse = |reason| Verdict::Refused { reason };
    if let Some(bad) = validate(change) {
        return refuse(Reason::Malformed(bad));
    }
    // Wave9 Fix 1. The durability gate comes before the ledger is read at
    // all: a ledger the store could not verify is not evidence of anything,
    // and in particular an *absence* in it is not evidence that nothing was
    // published. Reading it first and only then weighing durability would
    // mean trusting exactly the thing that failed to verify.
    if facts.durability != Durability::Verified {
        return match intent {
            // REC04: the caller is told to look again, and nothing is written.
            Intent::ResumeAfterLostResponse => Verdict::UnconfirmedAfterPublish {
                change_id: change.change_id.clone(),
            },
            Intent::Fresh => refuse(Reason::FactsNotDurable {
                durability: facts.durability,
            }),
        };
    }

    let ledger = Ledger::over(facts);
    if let Some(change_id) = ledger.duplicate_change_ids() {
        return refuse(Reason::LedgerAmbiguous {
            change_id: change_id.to_string(),
        });
    }

    // Duplicate lookup comes before the base compare: a replay of a change
    // that is already a conflict copy is still that same conflict copy, and
    // must not be weighed against the head a second time.
    if let Some(known) = ledger.by_change_id(&change.change_id) {
        let offered = change.fingerprint();
        if known.fingerprint != offered {
            return refuse(Reason::ContentCollision {
                committed: known.fingerprint.clone(),
                offered,
            });
        }
        return Verdict::Duplicate {
            receipt: Receipt {
                key: known.key.clone(),
                change_id: known.change_id.clone(),
                base: known.base,
                head: known.head,
                revision: known.revision,
                slot: known.slot,
                digest: known.digest.clone(),
                status: known.status.clone(),
                durable: true,
                duplicate: true,
            },
        };
    }

    // Nothing published under this id, in a ledger that did verify — so this
    // absence is evidence. A resume has nothing to resume.
    if intent == Intent::ResumeAfterLostResponse {
        return refuse(Reason::NothingPublished);
    }

    let head = ledger.head(&change.key);
    let applied = change.base == head;
    let receipt = Receipt {
        key: change.key.clone(),
        change_id: change.change_id.clone(),
        base: change.base,
        head,
        revision: if applied { Some(change.base + 1) } else { None },
        slot: facts.next_slot,
        digest: change.digest.clone(),
        status: if applied { "applied" } else { "conflict" }.to_string(),
        durable: true,
        duplicate: false,
    };
    let publish = Publish {
        slot: facts.next_slot,
        status: receipt.status.clone(),
    };
    if applied {
        Verdict::Applied { receipt, publish }
    } else {
        Verdict::ConflictPreserved { receipt, publish }
    }
}

/// Field-level validation against the store.mjs limits only. Returns the first
/// failing field, never a value: a refusal must not echo what it refused.
fn validate(change: &Change) -> Option<&'static str> {
    if !SOURCES.contains(&change.key.source.as_str()) {
        return Some("source");
    }
    if !KINDS.contains(&change.key.kind.as_str()) {
        return Some("kind");
    }
    if change.key.id.is_empty() || change.key.id.chars().count() > MAX_ID_CHARS {
        return Some("id");
    }
    if change.change_id.is_empty() || change.change_id.chars().count() > MAX_CHANGE_ID_CHARS {
        return Some("changeId");
    }
    if change.digest.len() != 64
        || !change
            .digest
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Some("digest");
    }
    None
}

// --------------------------------------------------------------- the wire

/// `{ intent, change, facts }` — one decision, nothing else. Every rejection is
/// a stable `records/...` category and never a partial success value.
pub fn dispatch(payload: &Value) -> Result<Value, &'static str> {
    let map = payload.as_object().ok_or("records/not-an-object")?;
    if !keys_exactly(map, &["change", "facts", "intent"]) {
        return Err("records/malformed-request");
    }
    let intent = match map["intent"].as_str() {
        Some("fresh") => Intent::Fresh,
        Some("resume-after-lost-response") => Intent::ResumeAfterLostResponse,
        // A missing or unknown intent is never read as the safer one.
        _ => return Err("records/intent-malformed"),
    };
    let change = read_change(&map["change"])?;
    let facts = read_facts(&map["facts"])?;
    let mut out = render(&decide(&facts, &change, intent));
    // Wave9 Fix 1: every verdict says what was observed about the facts it was
    // decided from, so a caller never has to assume which of the three it was.
    if let Some(map) = out.as_object_mut() {
        map.insert(
            "durability".into(),
            Value::String(facts.durability.as_str().into()),
        );
    }
    Ok(out)
}

fn read_change(value: &Value) -> Result<Change, &'static str> {
    let map = value.as_object().ok_or("records/change-malformed")?;
    if !keys_exactly(map, &["base", "changeId", "digest", "id", "kind", "source"]) {
        return Err("records/change-malformed");
    }
    Ok(Change {
        key: read_key(map)?,
        change_id: text(map, "changeId")?.to_string(),
        base: number(map, "base")?,
        digest: text(map, "digest")?.to_string(),
    })
}

fn read_key(map: &Map<String, Value>) -> Result<Key, &'static str> {
    Ok(Key {
        source: text(map, "source")?.to_string(),
        kind: text(map, "kind")?.to_string(),
        id: text(map, "id")?.to_string(),
    })
}

fn read_facts(value: &Value) -> Result<Facts, &'static str> {
    let map = value.as_object().ok_or("records/facts-malformed")?;
    if !keys_exactly(
        map,
        &["committed", "conflicted", "durability", "live", "nextSlot"],
    ) {
        return Err("records/facts-malformed");
    }
    // Wave9 Fix 1: three distinct values, and no default. An absent or
    // unknown durability is a malformed fact, never read as the safer one and
    // never read as the permissive one.
    let durability = match map["durability"].as_str() {
        Some("verified") => Durability::Verified,
        Some("not-verified") => Durability::NotVerified,
        Some("not-observed") => Durability::NotObserved,
        _ => return Err("records/facts-malformed"),
    };
    // Wave9 Fix 1. An unobserved ledger is sent *as* null, never as an empty
    // list: "the store reported nothing" and "the store reported nothing is
    // there" are the two situations this whole fix exists to keep apart. The
    // two are tied together structurally — a null ledger is only accepted
    // alongside a durability that is not `Verified`, and a `Verified`
    // durability requires a ledger that was actually read.
    let unobserved = ["committed", "conflicted", "live", "nextSlot"]
        .iter()
        .filter(|key| map[**key].is_null())
        .count();
    if unobserved != 0 {
        if unobserved != 4 || durability == Durability::Verified {
            return Err("records/facts-malformed");
        }
        return Ok(Facts {
            durability,
            next_slot: 0,
            live: BTreeMap::new(),
            committed: Vec::new(),
            conflicted: Vec::new(),
        });
    }
    let mut live = BTreeMap::new();
    for row in array(map, "live")? {
        let row = row.as_object().ok_or("records/facts-malformed")?;
        if !keys_exactly(row, &["id", "kind", "revision", "slot", "source"]) {
            return Err("records/facts-malformed");
        }
        let key = read_key(row)?;
        let entry = Live {
            revision: number(row, "revision")?,
            slot: number(row, "slot")?,
        };
        // One key cannot have two live revisions; the facts are refused, not
        // reduced to whichever row happened to come last.
        if live.insert(key, entry).is_some() {
            return Err("records/facts-malformed");
        }
    }
    Ok(Facts {
        durability,
        next_slot: number(map, "nextSlot")?,
        live,
        committed: read_committed(map)?,
        conflicted: read_conflicted(map)?,
    })
}

fn read_committed(map: &Map<String, Value>) -> Result<Vec<Committed>, &'static str> {
    let mut rows = Vec::new();
    for row in array(map, "committed")? {
        let row = row.as_object().ok_or("records/facts-malformed")?;
        if !keys_exactly(
            row,
            &[
                "base",
                "changeId",
                "digest",
                "fingerprint",
                "head",
                "id",
                "kind",
                "revision",
                "slot",
                "source",
                "status",
            ],
        ) {
            return Err("records/facts-malformed");
        }
        let status = text(row, "status")?;
        if !["applied", "conflict"].contains(&status) {
            return Err("records/facts-malformed");
        }
        // `revision` is null exactly for a conflict row — store.mjs:778.
        let revision = match (&row["revision"], status) {
            (Value::Null, "conflict") => None,
            (value, "applied") => Some(value.as_u64().ok_or("records/facts-malformed")?),
            _ => return Err("records/facts-malformed"),
        };
        rows.push(Committed {
            key: read_key(row)?,
            change_id: text(row, "changeId")?.to_string(),
            fingerprint: text(row, "fingerprint")?.to_string(),
            base: number(row, "base")?,
            head: number(row, "head")?,
            revision,
            slot: number(row, "slot")?,
            digest: text(row, "digest")?.to_string(),
            status: status.to_string(),
        });
    }
    Ok(rows)
}

fn read_conflicted(map: &Map<String, Value>) -> Result<Vec<Key>, &'static str> {
    let mut keys = Vec::new();
    for row in array(map, "conflicted")? {
        let row = row.as_object().ok_or("records/facts-malformed")?;
        if !keys_exactly(row, &["id", "kind", "source"]) {
            return Err("records/facts-malformed");
        }
        keys.push(read_key(row)?);
    }
    Ok(keys)
}

/// One verdict as the wire value. The `verdict` string is the typed result and
/// the only thing a caller should branch on; `publish` is present exactly when
/// something may be written.
fn render(verdict: &Verdict) -> Value {
    let mut out = Map::new();
    let (name, receipt, publish) = match verdict {
        Verdict::Applied { receipt, publish } => ("applied", Some(receipt), Some(publish)),
        Verdict::Duplicate { receipt } => ("duplicate", Some(receipt), None),
        Verdict::ConflictPreserved { receipt, publish } => {
            ("conflict-preserved", Some(receipt), Some(publish))
        }
        Verdict::Refused { reason } => {
            out.insert("reason".into(), reason_of(reason));
            ("refused", None, None)
        }
        Verdict::UnconfirmedAfterPublish { change_id } => {
            out.insert(
                "lookUpAgain".into(),
                json!({ "changeId": change_id, "additionalWrites": 0 }),
            );
            ("unconfirmed-after-publish", None, None)
        }
    };
    out.insert("verdict".into(), Value::String(name.into()));
    out.insert(
        "receipt".into(),
        receipt.map(receipt_value).unwrap_or(Value::Null),
    );
    out.insert(
        "publish".into(),
        publish
            .map(|p| json!({ "slot": p.slot, "status": p.status }))
            .unwrap_or(Value::Null),
    );
    Value::Object(out)
}

/// Exactly the twelve fields of `receiptOf()` — store.mjs:276.
fn receipt_value(receipt: &Receipt) -> Value {
    json!({
        "changeId": receipt.change_id,
        "source": receipt.key.source,
        "kind": receipt.key.kind,
        "id": receipt.key.id,
        "base": receipt.base,
        "status": receipt.status,
        "revision": receipt.revision,
        "head": receipt.head,
        "slot": receipt.slot,
        "digest": receipt.digest,
        "durable": receipt.durable,
        "duplicate": receipt.duplicate,
    })
}

/// A refusal names its category and, for a collision, the two fingerprints it
/// compared — never a body, a path or an id it was not given.
fn reason_of(reason: &Reason) -> Value {
    match reason {
        Reason::Malformed(field) => json!({ "category": "malformed", "field": field }),
        Reason::ContentCollision { committed, offered } => json!({
            "category": "content-collision", "committed": committed, "offered": offered }),
        Reason::FactsNotDurable { durability } => {
            json!({ "category": "facts-not-durable", "durability": durability.as_str() })
        }
        Reason::LedgerAmbiguous { change_id } => {
            json!({ "category": "ledger-ambiguous", "changeId": change_id })
        }
        Reason::NothingPublished => json!({ "category": "nothing-published" }),
    }
}

// ------------------------------------------------------------- small helpers

fn keys_exactly(map: &Map<String, Value>, wanted: &[&str]) -> bool {
    map.len() == wanted.len() && wanted.iter().all(|key| map.contains_key(*key))
}

fn text<'a>(map: &'a Map<String, Value>, key: &str) -> Result<&'a str, &'static str> {
    map.get(key)
        .and_then(Value::as_str)
        .ok_or("records/malformed-request")
}

fn number(map: &Map<String, Value>, key: &str) -> Result<u64, &'static str> {
    map.get(key)
        .and_then(Value::as_u64)
        .ok_or("records/malformed-request")
}

fn array<'a>(map: &'a Map<String, Value>, key: &str) -> Result<&'a Vec<Value>, &'static str> {
    map.get(key)
        .and_then(Value::as_array)
        .ok_or("records/facts-malformed")
}
