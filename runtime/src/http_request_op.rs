//! U21/B07 — the JSON boundary of [`crate::http_request`].
//!
//! Same convention as [`crate::isolation_op`]: one `dispatch(op, payload)`,
//! ops it does not own refused without running anything, its own namespaced
//! errors. **Read-only by construction**: it decides admission and writes
//! nothing — an admitted change is handed to C02's verdict by the caller that
//! holds the store, and the published facts this op reasons over are supplied
//! in the request, never looked up.
//!
//! Strict reading: an absent fact is not a permissive one. No
//! `listener_binding` is the named gap, not an admission; a
//! `held_lease_generation` nobody read matches no stated generation; an
//! unparsable fact is a named refusal and nothing is coerced.
//!
//! **U21b.** `authorised` is not an input: a request that carries the key at
//! all is refused `/authorisation_in_request` before any fact is read, and
//! the answer says `would_reach_writer`, never `reaches_writer`, with
//! `admission_is_not_authority: true` on every answer. No header value, token, id or body is echoed into any
//! answer (`A.md:141`) — the answer carries names, a status and a slot number.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;

use serde_json::{json, Map, Value};

use crate::http_request::{
    decide, Binding, ListenerBinding, Observed, Published, Refusal, Request, Verdict,
};

/// The single entry point. Only `"http-request"` is owned here.
///
/// # Errors
/// An unsupported op, a payload that is not an object, or a malformed fact.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    if op != crate::http_request::PROVISIONAL_OP {
        return Err("http_request/unsupported-op");
    }
    let obj = payload
        .as_object()
        .ok_or(Refusal::PayloadMustBeObject.name())?;
    // **U21b, before any other check.** A request does not get to state its own
    // authorisation: the field is refused for existing, whatever its value, and
    // before a single fact of the request is read. Accepting it — even as
    // `false` — is what let two caller-stated booleans add up to an admission.
    if obj.contains_key("authorised") {
        return Err(Refusal::AuthorisationInRequest.name());
    }
    Ok(render(&decide(&read_request(obj)?)))
}

// ------------------------------------------------------------------ reading

fn flag(value: Option<&Value>, error: &'static str) -> Result<bool, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(flag)) => Ok(*flag),
        Some(_) => Err(error),
    }
}

fn text(value: Option<&Value>, error: &'static str) -> Result<String, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(word)) => Ok(word.clone()),
        Some(_) => Err(error),
    }
}

fn maybe_text(value: Option<&Value>, error: &'static str) -> Result<Option<String>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(word)) => Ok(Some(word.clone())),
        Some(_) => Err(error),
    }
}

/// Header names are compared lower-cased; values are read but never rendered.
fn headers(value: Option<&Value>) -> Result<BTreeMap<String, String>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(BTreeMap::new()),
        Some(Value::Object(rows)) => {
            let mut out = BTreeMap::new();
            for (name, row) in rows {
                let Value::String(word) = row else {
                    return Err("http_request/invalid-headers");
                };
                out.insert(name.to_lowercase(), word.clone());
            }
            Ok(out)
        }
        Some(_) => Err("http_request/invalid-headers"),
    }
}

fn observed(value: Option<&Value>) -> Result<Observed, &'static str> {
    let obj = value
        .and_then(Value::as_object)
        .ok_or("http_request/invalid-observed")?;
    Ok(Observed {
        method: text(obj.get("method"), "http_request/invalid-observed")?,
        authority: text(obj.get("authority"), "http_request/invalid-observed")?,
        origin: text(obj.get("origin"), "http_request/invalid-observed")?,
        headers: headers(obj.get("headers"))?,
        path: text(obj.get("path"), "http_request/invalid-observed")?,
        body_shape: text(obj.get("body_shape"), "http_request/invalid-observed")?,
    })
}

/// The published changes the caller looked at. **Absent is not observed**, not
/// an empty store: `[]` is "listed, none there" (U21-1, same shape).
fn published(value: Option<&Value>) -> Result<Option<Vec<Published>>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(rows)) => {
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let row = row
                    .as_object()
                    .ok_or("http_request/invalid-published-row")?;
                out.push(Published {
                    change_id: text(row.get("change_id"), "http_request/invalid-published-row")?,
                    body_digest: text(
                        row.get("body_digest"),
                        "http_request/invalid-published-row",
                    )?,
                    base: text(row.get("base"), "http_request/invalid-published-row")?,
                    slot: row
                        .get("slot")
                        .and_then(Value::as_u64)
                        .ok_or("http_request/invalid-published-row")?,
                });
            }
            Ok(Some(out))
        }
        Some(_) => Err("http_request/invalid-published"),
    }
}

fn binding(value: Option<&Value>) -> Result<Binding, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Binding::default()),
        Some(Value::Object(obj)) => Ok(Binding {
            change_id: maybe_text(obj.get("change_id"), "http_request/invalid-binding")?,
            base: maybe_text(obj.get("base"), "http_request/invalid-binding")?,
            body_digest: maybe_text(obj.get("body_digest"), "http_request/invalid-binding")?,
            published: published(obj.get("published"))?,
            head: maybe_text(obj.get("head"), "http_request/invalid-binding")?,
        }),
        Some(_) => Err("http_request/invalid-binding"),
    }
}

/// The listener binding the adapter proved. Absent is **not observed** — it is
/// the named gap, never a listener taken on trust. The key is
/// `listener_binding`: U21b's design calls it `binding`, which is already this
/// request's *change* binding, so the one word is qualified rather than
/// overloaded. **Provisional**, like every public name here.
fn listener(value: Option<&Value>) -> Result<Option<ListenerBinding>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(obj)) => Ok(Some(ListenerBinding {
            lease_generation: obj
                .get("lease_generation")
                .and_then(Value::as_u64)
                .ok_or("http_request/invalid-lease-generation")?,
            local_addr: text(
                obj.get("local_addr"),
                "http_request/invalid-listener-binding",
            )?,
            accepted_peer_addr: text(
                obj.get("accepted_peer_addr"),
                "http_request/invalid-listener-binding",
            )?,
        })),
        Some(_) => Err("http_request/invalid-listener-binding"),
    }
}

fn read_request(obj: &Map<String, Value>) -> Result<Request, &'static str> {
    Ok(Request {
        observed: observed(obj.get("observed"))?,
        binding: binding(obj.get("binding"))?,
        listener: listener(obj.get("listener_binding"))?,
        // The generation the adapter holds now. Absent means it did not look,
        // which can never match a stated one.
        held_lease_generation: match obj.get("held_lease_generation") {
            None | Some(Value::Null) => None,
            Some(value) => Some(
                value
                    .as_u64()
                    .ok_or("http_request/invalid-lease-generation")?,
            ),
        },
        bound_local_addr: text(
            obj.get("bound_local_addr"),
            "http_request/invalid-bound-local-addr",
        )?,
        disconnected_after_dispatch: flag(
            obj.get("disconnected_after_dispatch"),
            "http_request/invalid-disconnect",
        )?,
    })
}

// ----------------------------------------------------------------- rendering

/// The answer, under the kernel's own names. `duplicate_of` is **absent**
/// unless a re-send met a published slot.
fn render(verdict: &Verdict) -> Value {
    let mut out = Map::new();
    out.insert("section".to_string(), json!("B07"));
    out.insert("outcome".to_string(), json!(verdict.outcome.name()));
    out.insert("admitted".to_string(), json!(verdict.admitted));
    out.insert(
        "step_reached".to_string(),
        json!(verdict.step_reached.name()),
    );
    out.insert(
        "status".to_string(),
        verdict.status.map_or(Value::Null, |status| json!(status)),
    );
    out.insert(
        "would_reach_writer".to_string(),
        json!(verdict.would_reach_writer),
    );
    // On **every** answer, including every refusal and the gap: this verdict is
    // a classification of a request, not an admission to the writer and not a
    // statement that anybody was authenticated. No reader has to infer it.
    out.insert("admission_is_not_authority".to_string(), json!(true));
    if let Some(slot) = verdict.duplicate_of {
        out.insert("duplicate_of".to_string(), json!(slot));
    }
    out.insert(
        "conflict_retained".to_string(),
        json!(verdict.conflict_retained),
    );
    out.insert(
        "retracts_change".to_string(),
        json!(verdict.retracts_change),
    );
    out.insert(
        "reasons".to_string(),
        Value::Array(
            verdict
                .reasons
                .iter()
                .map(|reason| json!(reason.name()))
                .collect(),
        ),
    );
    Value::Object(out)
}
