//! G08 — the sync journal's durable state, reading side, as a pure kernel.
//!
//! Scope (task 1384, G08): given facts an adapter has read out of an isolated
//! metadata store through the **unchanged** `modules/sync/journal.mjs`, this
//! module answers what may happen to one document *before* anything is
//! written. It performs no I/O, opens nothing, holds no state between calls
//! and moves no credential. It defines no new schema: every name and limit
//! below is mirrored from that module and cited there.
//!
//! What is deliberately **not** claimed, because the spec did not read it
//! (G.md:169): transport, authentication and the coordinator's internals.
//! Publishing under an exclusive writer is the later half (P7) and is not in
//! this cut either — a `Commit` answer here is permission to call the existing
//! `commit`, never a write and never a claim that one is safe to race.
//!
//! Two things this module refuses to conflate:
//!
//! * **A sequence is not a slot.** [`Seq`] and [`Slot`] are separate types
//!   with no conversion between them, because the journal's own contract says
//!   so (G.md:171, "seq와 슬롯 번호를 동일시하지 않는다"): the sequence lives
//!   in the immutable change id and the slot is wherever the store put it.
//! * **"Not observed" is not "absent".** [`Observed`] has three states, so a
//!   fact nobody looked up can never be read as a fact that came back empty.
//!   Every answer that needs a missing fact is [`Decision::CannotDecide`],
//!   never a guess in either direction.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

/// Layouts the journal understands: 1 is the full body, 2 the compact denial
/// representation (`journal.mjs:46`, `:89`).
const LAYOUTS: [u64; 2] = [1, 2];

/// A document sequence. Monotonic, carried in the change id, and never a slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Seq(pub u64);

/// A store slot number. Wherever the store happened to put a record, and never
/// a sequence.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Slot(pub u64);

/// What a lookup actually did, as three distinct outcomes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Observed<T> {
    /// It was looked up and it was there.
    Present(T),
    /// It was looked up and it was not there.
    Absent,
    /// Nobody looked. This is never read as `Absent`.
    NotObserved,
}

impl<T> Observed<T> {
    pub fn is_observed(&self) -> bool {
        !matches!(self, Observed::NotObserved)
    }
}

/// The durability token the journal hands out in an ack
/// (`receipt:<slot>:<16 hex>`, `journal.mjs:49`). Opaque here: this module
/// never parses it, it only carries what a lookup returned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Token(pub String);

/// The document the caller wants committed. The body never reaches this
/// module: it is represented by the digest its reader already computed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Document {
    pub seq: Seq,
    pub digest: String,
    /// Devices this document would record as admitted.
    /// Devices the document admits. Wave18 / G8c: this was a plain `Vec`, so a
    /// caller whose own devices key could not be read sent an empty list and
    /// the document was weighed as admitting nobody. It is three-valued now,
    /// and an unobserved one is declined rather than read as "admits nothing".
    pub admits: Observed<Vec<String>>,
    /// The journal's own change identity for this document at this sequence —
    /// the 32 hex characters its `changeId` carries (`journal.mjs:78`). J6QA
    /// F5: the comparison at a sequence used to be against a digest the
    /// adapter could obtain only at the head, so a document below the head was
    /// never judged. This identity exists for every sequence the journal
    /// holds, so it can be compared wherever the sequence is held.
    pub identity: String,
}

/// Everything the kernel may know about one journal, as the adapter read it.
#[derive(Debug, Clone)]
pub struct Facts {
    /// `frame`'s layout number (`journal.mjs:46`, `:89`).
    ///
    /// Three-valued like every other fact in this call (Sweep1
    /// `sync-state.mjs:214`). A reserved record carrying no layout number used
    /// to be reported as layout **1** — the one supported value — so a record
    /// this module cannot speak for was indistinguishable from one it can.
    pub layout: Observed<u64>,
    /// Whether this directory is the isolated metadata store and holds no
    /// record but the reserved one (`journal.mjs:221` refuses otherwise).
    pub isolated: Observed<bool>,
    /// The head the caller remembers from its **own earlier** read.
    ///
    /// Three-valued, and `NotObserved` is not a licence (Sweep1
    /// `sync-state.mjs:169`). It used to default to the head just observed, and
    /// then the two could never disagree, so `RefuseMovedHead` was unreachable
    /// for every caller that passed none — the single protection against a head
    /// that moved underneath a caller, disabled by a default.
    pub expected_head: Observed<u64>,
    /// The head just observed in the store.
    pub head: Observed<u64>,
    /// The last committed sequence, or `Absent` for a journal with none.
    pub last_seq: Observed<Seq>,
    /// What `tokenForSeq(doc.seq)` returned.
    pub by_seq: Observed<Token>,
    /// The digest of the document the journal **holds** at `doc.seq`, canonical
    /// in the same way the offered document's digest is.
    ///
    /// J4QA F1. Without this, already-committed was decided from the sequence
    /// alone: any sequence with a token answered already-committed and handed
    /// the caller the stored receipt, whatever document was offered. A journal
    /// cannot restore a document for a sequence below its head, so this is
    /// often `NotObserved` — and then the question cannot be answered at all,
    /// which is the honest outcome, not a receipt.
    pub committed_identity: Observed<String>,
    /// The identity the journal holds at the offered document's own sequence.
    pub discarded: Observed<Vec<String>>,
    /// The reviewed recovery this document was offered as. `Absent` for every
    /// ordinary commit, which is what a request without this fact means.
    pub recovery: Observed<Recovery>,
}

/// One reviewed recovery, as values to compare and never as a claim that they
/// agree. The coordinator names the device, the document it started from and
/// the one it produced. The adapter made the permitted document again from the
/// one the journal holds. All four identities are the journal's own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recovery {
    pub device: String,
    /// The device's status in the held document.
    pub status: String,
    /// Whether the device is quarantined in the held document.
    pub quarantined: bool,
    /// The head the journal remembered when it took the recovery.
    pub head: u64,
    /// The sequence of the held document.
    pub held_seq: Seq,
    pub held: String,
    pub started_from: String,
    pub produced: String,
    pub rebuilt: String,
}

impl Recovery {
    /// Whether this is the single step from the held document to `doc`: a
    /// device that was approved again and only waits for its review, the same
    /// journal state on both sides, and no other change in the document.
    fn leads_to(&self, doc: &Document, head: u64, last_seq: Option<Seq>) -> bool {
        self.status == "approved"
            && self.quarantined
            && self.head == head
            && Some(self.held_seq) == last_seq
            && self.held_seq.0.checked_add(1) == Some(doc.seq.0)
            && self.held == self.started_from
            && self.produced == doc.identity
            && self.rebuilt == doc.identity
    }
}

/// What may happen, decided before anything is written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// The existing `commit` may be called, against this base.
    Commit { base: u64, seq: Seq },
    /// This sequence is already in the journal. Re-read the stored receipt
    /// through this token; do not commit it again (G08-R).
    AlreadyCommitted { token: Token, seq: Seq },
    /// The document is behind what the journal already holds.
    RefuseStaleSequence { offered: Seq, committed: Seq },
    /// The journal holds this sequence, but holds a **different** document at
    /// it. Carries the sequence and nothing else: in particular it never
    /// carries the token, because that receipt belongs to the document that was
    /// committed and not to the one offered (J4QA F1).
    RefuseDifferentDocumentAtSequence { seq: Seq },
    /// Another writer moved the head between the read and now.
    RefuseMovedHead { expected: u64, observed: u64 },
    /// `frame` cannot speak for this layout.
    RefuseUnsupportedLayout { layout: u64 },
    /// Not the isolated metadata store.
    RefuseNonIsolatedStore,
    /// Committing this document would re-admit a device the journal holds as
    /// discarded. A restart is not a review (G.md:175). Also the answer to a
    /// recovery that is not exactly the one step it may be.
    RefuseDiscardedStateReversed { device: String },
    /// A fact this answer depends on was never observed. Names which.
    CannotDecide { missing: &'static str },
}

/// Resolving one token handed out in an ack, as its own question with its own
/// three answers — `journal.mjs:365` returns the receipt, or `null` for a
/// token it never issued, and *throws* for a journal it cannot replay. Those
/// last two are different situations and are kept apart here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TokenAnswer {
    /// The journal issued it and this is the slot it names.
    Receipt { slot: Slot },
    /// Syntactically valid, never issued. Not a guess, and not damage.
    NoReceipt,
    /// The journal could not be replayed, so nothing was observed.
    CannotDecide,
}

/// The G08 order, applied to one document (G.md:175): check the store it is
/// in, then the layout, then whether this sequence is already held, then the
/// sequence, then the head, then the persisted admission state.
///
/// The already-committed question comes **before** the stale question on
/// purpose. After a lost response the caller resends the same document, and
/// its sequence is then no longer greater than the last committed one. Asking
/// "is it stale?" first would refuse a document that is in fact already safely
/// committed, and the caller would never learn that its write landed — which
/// is exactly the G08-R failure.
pub fn decide(facts: &Facts, doc: &Document) -> Decision {
    // The store itself, before anything about the document.
    match &facts.isolated {
        Observed::Present(false) => return Decision::RefuseNonIsolatedStore,
        Observed::Absent => return Decision::RefuseNonIsolatedStore,
        Observed::NotObserved => {
            return Decision::CannotDecide {
                missing: "whether this is the isolated metadata store",
            }
        }
        Observed::Present(true) => {}
    }
    let layout = match &facts.layout {
        Observed::Present(layout) => *layout,
        Observed::Absent | Observed::NotObserved => {
            return Decision::CannotDecide {
                missing: "the layout number",
            }
        }
    };
    if !LAYOUTS.contains(&layout) {
        return Decision::RefuseUnsupportedLayout { layout };
    }

    // G08-R and J4QA F1. A sequence the journal already holds is never
    // committed again — but "already committed" is a statement about a
    // *document*, not about a number. It may be answered only when the document
    // offered is the one the journal holds at that sequence; a different
    // document there is a stale writer, and the stored receipt belongs to
    // somebody else's write.
    if let Observed::Present(token) = &facts.by_seq {
        return match &facts.committed_identity {
            Observed::Present(held) if *held == doc.identity => Decision::AlreadyCommitted {
                token: token.clone(),
                seq: doc.seq,
            },
            Observed::Present(_) => Decision::RefuseDifferentDocumentAtSequence { seq: doc.seq },
            // The journal holds the sequence and still could not say what it
            // holds there. That is now unusual — the identity is in the
            // `changeId` of every sequence it holds — so it stays undecided
            // rather than guessing: a receipt would be handed over on an
            // assumption, and a refusal would deny an honest resend.
            Observed::Absent | Observed::NotObserved => Decision::CannotDecide {
                missing: "the identity committed at that sequence",
            },
        };
    }

    let committed = match &facts.last_seq {
        Observed::Present(seq) => Some(*seq),
        Observed::Absent => None,
        Observed::NotObserved => {
            return Decision::CannotDecide {
                missing: "the last committed sequence",
            }
        }
    };
    if let Some(committed) = committed {
        if doc.seq <= committed {
            // Behind the journal, and `by_seq` did not find it — so it is not
            // an already-committed resend either. If nobody looked it up, that
            // distinction is unavailable and this must not be guessed.
            if !facts.by_seq.is_observed() {
                return Decision::CannotDecide {
                    missing: "a lookup by sequence",
                };
            }
            return Decision::RefuseStaleSequence {
                offered: doc.seq,
                committed,
            };
        }
    }

    let observed = match &facts.head {
        Observed::Present(head) => *head,
        Observed::Absent => 0,
        Observed::NotObserved => {
            return Decision::CannotDecide {
                missing: "the current head",
            }
        }
    };
    // The head the caller remembers, which is the only thing a freshly observed
    // head can usefully be compared *with*. A caller that remembers none is
    // told so; it is never handed the head just read as though it had
    // remembered it, because that comparison can never fail.
    let expected = match &facts.expected_head {
        Observed::Present(head) => *head,
        Observed::Absent | Observed::NotObserved => {
            return Decision::CannotDecide {
                missing: "the head the caller read earlier",
            }
        }
    };
    if observed != expected {
        return Decision::RefuseMovedHead { expected, observed };
    }

    // A restart is not a review: a document that would re-admit a device the
    // journal holds as discarded is refused, by name. The one exception is a
    // reviewed recovery of exactly that device, proven by the values below.
    let admits = match &doc.admits {
        Observed::Present(admits) => admits,
        Observed::Absent | Observed::NotObserved => {
            return Decision::CannotDecide {
                missing: "the devices the document admits",
            }
        }
    };
    let readmitted: Vec<&String> = match &facts.discarded {
        Observed::NotObserved if !admits.is_empty() => {
            return Decision::CannotDecide {
                missing: "the discarded device state",
            }
        }
        Observed::Present(discarded) => admits.iter().filter(|d| discarded.contains(d)).collect(),
        _ => Vec::new(),
    };
    match &facts.recovery {
        Observed::Absent => {
            if let Some(device) = readmitted.first() {
                return Decision::RefuseDiscardedStateReversed {
                    device: (*device).clone(),
                };
            }
        }
        Observed::NotObserved => {
            return Decision::CannotDecide {
                missing: "the reviewed recovery",
            }
        }
        Observed::Present(recovery) => {
            // Any other device is named first, because the review was not of it.
            if let Some(device) = readmitted.iter().find(|d| ***d != recovery.device) {
                return Decision::RefuseDiscardedStateReversed {
                    device: (*device).clone(),
                };
            }
            if readmitted.len() != 1 || !recovery.leads_to(doc, observed, committed) {
                return Decision::RefuseDiscardedStateReversed {
                    device: recovery.device.clone(),
                };
            }
        }
    }

    Decision::Commit {
        base: observed,
        seq: doc.seq,
    }
}

/// Resolve one token, keeping "never issued" and "could not look" apart.
pub fn resolve_token(looked_up: &Observed<Slot>) -> TokenAnswer {
    match looked_up {
        Observed::Present(slot) => TokenAnswer::Receipt { slot: *slot },
        Observed::Absent => TokenAnswer::NoReceipt,
        Observed::NotObserved => TokenAnswer::CannotDecide,
    }
}

// --------------------------------------------------------------- the wire

/// `{ op: "sync-decide" }` with either `{ document, facts }` or `{ token }`.
/// Every rejection is a stable `sync/...` category and never a partial answer.
pub fn dispatch(payload: &Value) -> Result<Value, &'static str> {
    let map = payload.as_object().ok_or("sync/not-an-object")?;
    if keys_exactly(map, &["token"]) {
        return Ok(render_token(&resolve_token(&read_slot(&map["token"])?)));
    }
    if !keys_exactly(map, &["document", "facts"]) {
        return Err("sync/malformed-request");
    }
    let doc = read_document(&map["document"])?;
    let facts = read_facts(&map["facts"])?;
    Ok(render(&decide(&facts, &doc)))
}

/// `{ "observed": true, "slot": n }` / `{ "observed": true, "slot": null }` /
/// `{ "observed": false }` — the three states, never collapsed into a null.
fn read_slot(value: &Value) -> Result<Observed<Slot>, &'static str> {
    let map = value.as_object().ok_or("sync/malformed-request")?;
    match map.get("observed").and_then(Value::as_bool) {
        Some(false) => {
            if map.len() != 1 {
                return Err("sync/malformed-request");
            }
            Ok(Observed::NotObserved)
        }
        Some(true) => {
            if !keys_exactly(map, &["observed", "slot"]) {
                return Err("sync/malformed-request");
            }
            match &map["slot"] {
                Value::Null => Ok(Observed::Absent),
                value => Ok(Observed::Present(Slot(
                    value.as_u64().ok_or("sync/malformed-request")?,
                ))),
            }
        }
        None => Err("sync/malformed-request"),
    }
}

/// The same three states for any carried value, read by a caller-supplied rule.
fn read_observed<T>(
    value: &Value,
    field: &str,
    mut of: impl FnMut(&Value) -> Option<T>,
) -> Result<Observed<T>, &'static str> {
    let map = value.as_object().ok_or("sync/facts-malformed")?;
    match map.get("observed").and_then(Value::as_bool) {
        Some(false) => {
            if map.len() != 1 {
                return Err("sync/facts-malformed");
            }
            Ok(Observed::NotObserved)
        }
        Some(true) => {
            if map.len() != 2 || !map.contains_key(field) {
                return Err("sync/facts-malformed");
            }
            match &map[field] {
                Value::Null => Ok(Observed::Absent),
                carried => Ok(Observed::Present(
                    of(carried).ok_or("sync/facts-malformed")?,
                )),
            }
        }
        None => Err("sync/facts-malformed"),
    }
}

fn read_document(value: &Value) -> Result<Document, &'static str> {
    let map = value.as_object().ok_or("sync/document-malformed")?;
    if !keys_exactly(map, &["admits", "digest", "identity", "seq"]) {
        return Err("sync/document-malformed");
    }
    let digest = map["digest"]
        .as_str()
        .filter(|d| {
            d.len() == 64
                && d.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
        .ok_or("sync/document-malformed")?;
    // Exactly the 32 lowercase hex the journal's own `changeId` carries.
    let identity = map["identity"]
        .as_str()
        .filter(|d| {
            d.len() == 32
                && d.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
        .ok_or("sync/document-malformed")?;
    let admits = read_observed(&map["admits"], "admits", |value| {
        let mut out = Vec::new();
        for device in value.as_array()? {
            out.push(device.as_str()?.to_string());
        }
        Some(out)
    })
    .map_err(|_| "sync/document-malformed")?;
    Ok(Document {
        seq: Seq(map["seq"].as_u64().ok_or("sync/document-malformed")?),
        digest: digest.to_string(),
        identity: identity.to_string(),
        admits,
    })
}

/// The facts every request carries.
const FACTS: [&str; 8] = [
    "bySeq",
    "committedIdentity",
    "discarded",
    "expectedHead",
    "head",
    "isolated",
    "lastSeq",
    "layout",
];

fn read_facts(value: &Value) -> Result<Facts, &'static str> {
    let map = value.as_object().ok_or("sync/facts-malformed")?;
    // Only a reviewed recovery adds a ninth fact. Without it there is none.
    let recovery = match map.get("recovery") {
        Some(value) => read_observed(value, "recovery", read_recovery)?,
        None => Observed::Absent,
    };
    let carried = FACTS.len() + usize::from(map.contains_key("recovery"));
    if map.len() != carried || !FACTS.iter().all(|key| map.contains_key(*key)) {
        return Err("sync/facts-malformed");
    }
    Ok(Facts {
        layout: read_observed(&map["layout"], "layout", Value::as_u64)?,
        isolated: read_observed(&map["isolated"], "isolated", Value::as_bool)?,
        expected_head: read_observed(&map["expectedHead"], "expectedHead", Value::as_u64)?,
        head: read_observed(&map["head"], "head", Value::as_u64)?,
        last_seq: read_observed(&map["lastSeq"], "lastSeq", |v| v.as_u64().map(Seq))?,
        by_seq: read_observed(&map["bySeq"], "bySeq", |v| {
            v.as_str().map(|s| Token(s.to_string()))
        })?,
        committed_identity: read_observed(&map["committedIdentity"], "committedIdentity", |v| {
            v.as_str()
                .filter(|d| d.len() == 32 && d.bytes().all(|b| b.is_ascii_hexdigit()))
                .map(str::to_string)
        })?,
        // One entry that is not text spoils the list, as it does for `admits`:
        // dropping it would say that a blocked device is not blocked.
        discarded: read_observed(&map["discarded"], "discarded", |v| {
            v.as_array()?
                .iter()
                .map(|row| row.as_str().map(str::to_string))
                .collect()
        })?,
        recovery,
    })
}

/// Every member has to be there and well formed, and there may be no other one.
fn read_recovery(value: &Value) -> Option<Recovery> {
    let map = value.as_object()?;
    if !keys_exactly(
        map,
        &[
            "device",
            "head",
            "held",
            "heldSeq",
            "produced",
            "quarantined",
            "rebuilt",
            "startedFrom",
            "status",
        ],
    ) {
        return None;
    }
    let text = |key: &str| map[key].as_str().map(str::to_string);
    // Exactly the 32 lowercase hex of the journal's own `changeId`.
    let identity = |key: &str| {
        text(key).filter(|d| {
            d.len() == 32
                && d.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
    };
    Some(Recovery {
        device: text("device")?,
        status: text("status")?,
        quarantined: map["quarantined"].as_bool()?,
        head: map["head"].as_u64()?,
        held_seq: Seq(map["heldSeq"].as_u64()?),
        held: identity("held")?,
        started_from: identity("startedFrom")?,
        produced: identity("produced")?,
        rebuilt: identity("rebuilt")?,
    })
}

/// One decision as the wire value. `decision` is the only field to branch on;
/// `base` and `seq` are present exactly when a commit may follow.
fn render(decision: &Decision) -> Value {
    let mut out = Map::new();
    let name = match decision {
        Decision::Commit { base, seq } => {
            out.insert("base".into(), json!(base));
            out.insert("seq".into(), json!(seq.0));
            "commit"
        }
        Decision::AlreadyCommitted { token, seq } => {
            out.insert("token".into(), json!(token.0));
            out.insert("seq".into(), json!(seq.0));
            "already-committed"
        }
        Decision::RefuseDifferentDocumentAtSequence { seq } => {
            // The sequence, and deliberately nothing else: no token, no digest,
            // no document.
            out.insert("detail".into(), json!({ "seq": seq.0 }));
            "refuse-different-document-at-sequence"
        }
        Decision::RefuseStaleSequence { offered, committed } => {
            out.insert(
                "detail".into(),
                json!({ "offered": offered.0, "committed": committed.0 }),
            );
            "refuse-stale-sequence"
        }
        Decision::RefuseMovedHead { expected, observed } => {
            out.insert(
                "detail".into(),
                json!({ "expected": expected, "observed": observed }),
            );
            "refuse-moved-head"
        }
        Decision::RefuseUnsupportedLayout { layout } => {
            out.insert("detail".into(), json!({ "layout": layout }));
            "refuse-unsupported-layout"
        }
        Decision::RefuseNonIsolatedStore => "refuse-non-isolated-store",
        Decision::RefuseDiscardedStateReversed { device } => {
            out.insert("detail".into(), json!({ "device": device }));
            "refuse-discarded-state-reversed"
        }
        Decision::CannotDecide { missing } => {
            out.insert("detail".into(), json!({ "missing": missing }));
            "cannot-decide"
        }
    };
    out.insert("decision".into(), Value::String(name.into()));
    Value::Object(out)
}

fn render_token(answer: &TokenAnswer) -> Value {
    match answer {
        TokenAnswer::Receipt { slot } => json!({ "answer": "receipt", "slot": slot.0 }),
        TokenAnswer::NoReceipt => json!({ "answer": "no-receipt" }),
        TokenAnswer::CannotDecide => json!({ "answer": "cannot-decide" }),
    }
}

fn keys_exactly(map: &Map<String, Value>, wanted: &[&str]) -> bool {
    map.len() == wanted.len() && wanted.iter().all(|key| map.contains_key(*key))
}
