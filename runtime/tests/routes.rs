//! Integration of the frozen domain modules into the runtime op table.
//!
//! Every case here calls the shipped `aigentry_runtime::route` — the same
//! function `main` hands to `serve` — with a real synthetic payload, so the
//! routing decision and the module contract are checked together. Nothing is
//! re-implemented locally and no handler is stubbed.

use serde_json::{json, Value};

use aigentry_runtime::route;

/// `route` must answer this op; a failure here is the op table, not the module.
fn ok(op: &str, payload: Value) -> Value {
    match route(op, &payload) {
        Ok(v) => v,
        Err(e) => panic!("route({op:?}) failed: {e}"),
    }
}

// ---------------------------------------------------------------- B03 diagnose

/// B03-N/B03-X: a required `missing` outranks a required `unknown`, and the
/// read-only `status` view of the same observation still exits 0.
#[test]
fn b03_required_missing_beats_required_unknown() {
    let out = ok(
        "diagnose",
        json!({"components": [
            {"name": "telepty", "required": true, "installed": false, "supported": true},
            {"name": "brain", "required": true, "installed": null, "supported": true},
            {"name": "devkit", "required": false, "installed": false, "supported": true}
        ]}),
    );
    assert_eq!(out["doctorExit"], json!(1), "{out}");
    assert_eq!(out["statusExit"], json!(0), "{out}");
    assert_eq!(out["components"][0]["status"], json!("missing"));
    assert_eq!(out["components"][1]["status"], json!("unknown"));
}

/// B03, through the route — **an absent `required` is unknown, not optional**
/// (Wave33bReview, `diagnose` ACCEPT_WITH_FIXES). `{name, installed: false}`
/// with no `required` used to answer `unavailable`, "an optional component is
/// not installed" — the weaker negative, asserted of a component nobody said
/// was optional. `required` was the one flag flattened with `unwrap_or(false)`
/// while `installed`, `supported`, `onPath` and `hubRoute` were all
/// `Option<bool>`; it now carries the same unknown the op already has.
#[test]
fn b03_an_absent_required_flag_is_unknown_not_optional() {
    let out = ok(
        "diagnose",
        json!({"components": [
            {"name": "telepty", "installed": false, "supported": true},
            {"name": "devkit", "required": false, "installed": false, "supported": true},
            {"name": "brain", "required": true, "installed": false, "supported": true}
        ]}),
    );
    // Unstated: neither "a required component is missing" nor "an optional one
    // is not installed" can be said, so neither is.
    assert_eq!(out["components"][0]["status"], json!("unknown"), "{out}");
    assert_eq!(out["components"][0]["required"], json!(null), "{out}");
    // Stated, both ways, unchanged.
    assert_eq!(
        out["components"][1]["status"],
        json!("unavailable"),
        "{out}"
    );
    assert_eq!(out["components"][2]["status"], json!("missing"), "{out}");

    // And on its own an unknown requirement is not a clean run: 7
    // (inconclusive), never 0. Asserted without the stated-required component,
    // which would decide the exit by itself and make this assertion idle.
    let alone = ok(
        "diagnose",
        json!({"components": [{"name": "telepty", "installed": false, "supported": true}]}),
    );
    assert_eq!(alone["doctorExit"], json!(7), "{alone}");
    // An optional component stays the clean case, so the two are told apart.
    let optional = ok(
        "diagnose",
        json!({"components": [{"name": "telepty", "required": false,
                               "installed": false, "supported": true}]}),
    );
    assert_eq!(optional["doctorExit"], json!(0), "{optional}");
}

/// B03-B: a budget outside 1–60000 is a usage error settled before any check,
/// so no component is judged.
#[test]
fn b03_timeout_outside_the_window_exits_2_and_judges_nothing() {
    let out = ok(
        "diagnose",
        json!({"components": [{"name": "telepty", "required": true,
                               "installed": false, "supported": true}],
               "timeoutMs": 60001}),
    );
    assert_eq!(out["doctorExit"], json!(2), "{out}");
    assert_eq!(out["components"], json!([]), "{out}");
}

// ----------------------------------------------------------------- E06 context

/// E06: an item of another owner is excluded before ranking, and the two
/// permitted items are included inside the stated budget.
#[test]
fn e06_selection_scopes_by_owner_then_ranks_required_first() {
    let out = ok(
        "context",
        json!({
            // The access facts are stated on every item. This case asserts
            // owner-scoping and required-first ranking, not what an unstated
            // fact means — and after Wave33bReview's fix an item carrying no
            // `visibility` is excluded before ranking, so leaving them unstated
            // would make this case assert nothing about ranking at all. Same
            // assertion, facts now stated.
            "project": "alpha", "owner": "u1", "task": "repo split decision",
            "budget_tokens": 100, "current_generation": 0,
            "items": [
                {"id": "a1", "project": "alpha", "owner": "u1", "required": false,
                 "text": "weather notes", "estimated_tokens": 30,
                 "visibility": "permitted", "revoked": false, "generation": 0},
                {"id": "a2", "project": "alpha", "owner": "u1", "required": true,
                 "text": "repo split decision record", "estimated_tokens": 40,
                 "visibility": "permitted", "revoked": false, "generation": 0},
                {"id": "b1", "project": "alpha", "owner": "u2", "required": true,
                 "text": "other owner secret", "estimated_tokens": 10,
                 "visibility": "permitted", "revoked": false, "generation": 0}
            ]
        }),
    );
    assert_eq!(out["status"], json!("ok"), "{out}");
    let included: Vec<&str> = out["included"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["id"].as_str().unwrap())
        .collect();
    assert_eq!(included, vec!["a2", "a1"], "{out}");
    assert_eq!(
        out["excluded"],
        json!([{"id": "b1", "reason": "not_owned"}]),
        "{out}"
    );
}

/// E06, through the route — **an absent access fact is never the permissive
/// answer** (Wave33bReview, `context` ACCEPT_WITH_FIXES). An item carrying no
/// `visibility` used to be packed while a stated `withheld` was excluded, and
/// the same held for `revoked` and `generation`. E06's input is an allow-list
/// (`E.md:101` 허용한 요약·변경 이력), and `E.md:110` (E06-X) requires every
/// exclusion to name its reason; no spec source states a default for these
/// fields, so each absent one excludes under its own name.
#[test]
fn e06_an_absent_access_fact_is_excluded_with_its_own_reason() {
    let out = ok(
        "context",
        json!({
            "project": "alpha", "owner": "u1", "task": "repo split decision",
            "budget_tokens": 100, "current_generation": 2,
            "items": [
                {"id": "ok1", "project": "alpha", "owner": "u1", "required": true,
                 "text": "repo split decision record", "estimated_tokens": 10,
                 "visibility": "permitted", "revoked": false, "generation": 2},
                {"id": "nov", "project": "alpha", "owner": "u1",
                 "text": "no visibility stated", "estimated_tokens": 10,
                 "revoked": false, "generation": 2},
                {"id": "nor", "project": "alpha", "owner": "u1",
                 "text": "no revocation stated", "estimated_tokens": 10,
                 "visibility": "permitted", "generation": 2},
                {"id": "nog", "project": "alpha", "owner": "u1",
                 "text": "no generation stated", "estimated_tokens": 10,
                 "visibility": "permitted", "revoked": false},
                {"id": "noo", "project": "alpha",
                 "text": "no owner stated", "estimated_tokens": 10,
                 "visibility": "permitted", "revoked": false, "generation": 2}
            ]
        }),
    );

    let included: Vec<&str> = out["included"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["id"].as_str().unwrap())
        .collect();
    assert_eq!(included, vec!["ok1"], "an unstated fact was packed: {out}");
    assert_eq!(
        out["excluded"],
        json!([
            // The kernel's words for these three changed with the absent-fact
            // cut: "nobody said" is now named as not observed, and only the
            // owner keeps `unstated`. The rule the case pins is unchanged —
            // an unobserved fact excludes the item by its own name.
            {"id": "nov", "reason": "visibility_not_observed"},
            {"id": "nor", "reason": "revocation_not_observed"},
            {"id": "nog", "reason": "generation_not_observed"},
            {"id": "noo", "reason": "owner_unstated"}
        ]),
        "{out}"
    );
}

/// E06: with no budget nothing is emitted — the full text is never shipped by
/// default.
#[test]
fn e06_absent_budget_holds_every_item() {
    let out = ok(
        "context",
        json!({"project": "alpha", "owner": "u1",
               "items": [{"id": "a1", "project": "alpha", "owner": "u1",
                          "text": "x", "estimated_tokens": 5}]}),
    );
    assert_eq!(out["status"], json!("budget_unknown"), "{out}");
    assert_eq!(out["included"], json!([]), "{out}");
}

// ------------------------------------------------------- G01 snapshot/receipt

const DENSE: &str = include_str!("../fixtures/dense.json");
/// The receipt the store derives for the conflicting change `ch-0005` of
/// `dense.json` — the expected value, not an input snapshot.
const RECEIPT_CONFLICT: &str = include_str!("../fixtures/receipt-conflict.json");

fn fixture(text: &str) -> Value {
    serde_json::from_str(text).expect("fixture is valid JSON")
}

/// G01: the dense store fixture verifies end to end and the checks echo the
/// counts the fixture actually carries.
#[test]
fn g01_dense_snapshot_verifies_through_the_route() {
    let snapshot = fixture(DENSE);
    let out = ok("snapshot", snapshot.clone());
    let checks = &out["checks"];
    assert_eq!(checks["op"], json!("snapshot"), "{checks}");
    assert_eq!(checks["slots"], snapshot["slots"], "{checks}");
    assert_eq!(
        checks["records"],
        json!(snapshot["records"].as_array().unwrap().len())
    );
    assert_eq!(out["data"], snapshot, "payload is returned unaltered");
}

/// G01: a receipt is derived from the verified ledger of the same snapshot,
/// and an id that is not in it never produces one.
#[test]
fn g01_receipt_resolves_a_change_id_against_the_verified_snapshot() {
    let snapshot = fixture(DENSE);
    let out = ok(
        "receipt",
        json!({"changeId": "ch-0005", "snapshot": snapshot.clone()}),
    );
    assert_eq!(out["data"], fixture(RECEIPT_CONFLICT), "{out}");
    assert_eq!(
        route(
            "receipt",
            &json!({"changeId": "ch-does-not-exist", "snapshot": snapshot})
        ),
        Err("receipt/unknown-change-id")
    );
}

// -------------------------------------------------------------- I04 audit gate

/// I04: a required case with no observation holds the gate, and a foreign
/// candidate fingerprint never counts as coverage.
#[test]
fn i04_audit_holds_on_a_missing_required_case() {
    let out = ok(
        "audit",
        json!({"section": "I04", "candidate": "cand-1",
        "required": ["T1", "T2"],
        "observed": [
            {"id": "T1", "candidate": "cand-1", "status": "passed"},
            {"id": "T2", "candidate": "cand-0", "status": "passed"}
        ]}),
    );
    assert_eq!(out["verdict"], json!("hold"), "{out}");
    assert_eq!(out["missing"], json!(["T2"]), "{out}");
    assert_eq!(out["passed"], json!(["T1"]), "{out}");
    assert_eq!(
        out["reasons"],
        json!(["required_missing", "candidate_fingerprint_mismatch"])
    );
}

// ----------------------------------------------------------------- C03 ready

/// C03-N: a dependant is not a candidate until its dependency has completed
/// *and* its result is verified; tasks default to unstarted.
#[test]
fn c03_ready_lists_only_independent_unstarted_tasks() {
    let plan = json!({"tasks": [{"id": "a", "deps": []}, {"id": "b", "deps": ["a"]}]});
    let out = ok("ready", plan);
    assert_eq!(out["ready"], json!(["a"]), "{out}");

    let done = json!({"tasks": [
        {"id": "a", "deps": [], "completed": true, "verified": true},
        {"id": "b", "deps": ["a"]}
    ]});
    assert_eq!(ok("ready", done)["ready"], json!(["b"]));
}

/// C03-N: a completed dependency whose result is not verified still blocks.
#[test]
fn c03_unverified_completion_does_not_release_the_dependant() {
    let out = ok(
        "ready",
        json!({"tasks": [
            {"id": "a", "deps": [], "completed": true},
            {"id": "b", "deps": ["a"]}
        ]}),
    );
    assert_eq!(out["ready"], json!([]), "{out}");
}

/// C03-X: a cycle is reported as a path and no task is offered.
#[test]
fn c03_cycle_is_reported_instead_of_a_ready_set() {
    let out = ok(
        "ready",
        json!({"tasks": [{"id": "a", "deps": ["b"]}, {"id": "b", "deps": ["a"]}]}),
    );
    assert_eq!(out["kind"], json!("cycle"), "{out}");
    assert_eq!(out["cycle"], json!(["a", "b", "a"]), "{out}");
    assert!(out.get("ready").is_none(), "{out}");
}

/// C03: a prerequisite that is not in the plan is flagged before assignment.
#[test]
fn c03_absent_prerequisite_is_flagged_before_any_candidate() {
    let out = ok("ready", json!({"tasks": [{"id": "a", "deps": ["ghost"]}]}));
    assert_eq!(out["kind"], json!("missing_prerequisites"), "{out}");
    assert_eq!(out["missingPrerequisites"], json!(["ghost"]), "{out}");
}

/// C03: two plan entries with the same id are a malformed plan, not a merge.
#[test]
fn c03_duplicate_task_ids_are_rejected() {
    assert_eq!(
        route(
            "ready",
            &json!({"tasks": [{"id": "a", "deps": []}, {"id": "a", "deps": []}]})
        ),
        Err("duplicate_task_id")
    );
}

// ------------------------------------------------- B06 interactive settlement

use std::cell::RefCell;
use std::io::{self, BufRead, BufWriter, Read, Write};
use std::rc::Rc;

/// The byte sink a buffered writer eventually drains into.
#[derive(Clone, Default)]
struct Sink(Rc<RefCell<Vec<u8>>>);

impl Write for Sink {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.borrow_mut().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// A reader that records how many bytes had reached `sink` at the moment the
/// engine came back for the *second* request — i.e. what an interactive peer
/// could already have read before it sends more input.
struct Probe {
    data: Vec<u8>,
    pos: usize,
    sink: Sink,
    /// Shared so the observation survives `serve` taking the reader by value.
    seen_before_second_read: Rc<RefCell<Option<usize>>>,
}

impl Read for Probe {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = (&self.data[self.pos..]).read(buf)?;
        self.pos += n;
        Ok(n)
    }
}

impl BufRead for Probe {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        let mut seen = self.seen_before_second_read.borrow_mut();
        if self.pos > 0 && seen.is_none() {
            *seen = Some(self.sink.0.borrow().len());
        }
        drop(seen);
        Ok(&self.data[self.pos..])
    }
    fn consume(&mut self, amt: usize) {
        self.pos = (self.pos + amt).min(self.data.len());
    }
}

/// B06: a request settles on the wire as soon as it is answered. With a
/// buffered writer — the one `main` builds — the first response must already
/// be readable by the peer before the engine asks for the next line, or an
/// interactive caller deadlocks waiting for a reply that only EOF releases.
#[test]
fn b06_each_frame_reaches_the_peer_before_the_next_line_is_read() {
    let sink = Sink::default();
    let observed: Rc<RefCell<Option<usize>>> = Rc::new(RefCell::new(None));
    let reader = Probe {
        data: concat!(
            "{\"version\":1,\"id\":\"r1\",\"op\":\"echo\",\"payload\":{\"k\":1}}\n",
            "{\"version\":1,\"id\":\"r2\",\"op\":\"echo\",\"payload\":{\"k\":2}}\n"
        )
        .as_bytes()
        .to_vec(),
        pos: 0,
        sink: sink.clone(),
        seen_before_second_read: Rc::clone(&observed),
    };
    let writer = BufWriter::new(sink.clone());

    // `serve` consumes the reader, so the observation is read back from the
    // shared cell the reader wrote it into.
    aigentry_runtime::serve(reader, writer, route).expect("serve");

    let settled = observed.borrow().expect("engine read a second line");
    assert!(
        settled > 0,
        "the first response was still buffered when the engine asked for the next request"
    );
    let text = String::from_utf8(sink.0.borrow().clone()).unwrap();
    assert_eq!(text.lines().count(), 2, "{text}");
}
