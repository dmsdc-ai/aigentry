//! U9 — the JSON boundary of [`crate::credential_gate`].
//!
//! Same convention as [`crate::isolation_op`]: one `dispatch(payload)`, its own
//! namespaced errors, nothing coerced. It calls [`credential_gate::decide`] and
//! renders the kernel's own names; it decides nothing of its own.
//!
//! **Read-only by construction, and it cannot be otherwise.** This module uses
//! `serde_json` and nothing else — no `std::fs`, no `std::net`, no
//! `std::process`, no `std::env` — so there is no path by which a request could
//! read a credential store, reach a listener or write a file. A test in
//! `tests/credential_gate_op.rs` reads this source and fails if any of those
//! appears.
//!
//! **No value is read, so no value can be echoed** (`A.md:141`). The reader
//! below never takes a credential value, a token, a header or a path off the
//! payload: from `observed.credential` it reads one boolean, from
//! `observed.origin` two, and from `observed.identity` nothing at all. A
//! `permitted`, `matches` or `verdict` key is `/invalid_request` — an answer is
//! never a permission a caller could replay.

#![forbid(unsafe_code)]

use serde_json::{json, Map, Value};

use crate::credential_gate::{
    decide, Credential, Fact, Identity, Listener, Origin, Refusal, Request, State, Surface, OP_NAME,
};

/// Keys that would make the request an assertion of permission rather than a
/// statement of facts. Refused wherever they appear, at either level.
const PERMISSION_KEYS: &[&str] = &["permitted", "matches", "verdict"];

/// The single entry point. Only [`OP_NAME`] is owned here.
///
/// # Errors
/// A payload that is not an object, a malformed fact, or a request that carries
/// a permission key.
pub fn dispatch(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("credential_gate/payload_must_be_object")?;
    refuse_permission_keys(obj)?;
    let observed = match obj.get("observed") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(rows)) => {
            refuse_permission_keys(rows)?;
            rows.clone()
        }
        Some(_) => return Err("credential_gate/payload_must_be_object"),
    };
    let request = Request {
        surface: surface(obj.get("surface"))?,
        identity: identity(observed.get("identity"))?,
        credential: credential(observed.get("credential"))?,
        origin: origin(observed.get("origin"))?,
    };
    Ok(render(&decide(&request)))
}

fn refuse_permission_keys(obj: &Map<String, Value>) -> Result<(), &'static str> {
    for key in PERMISSION_KEYS {
        if obj.contains_key(*key) {
            return Err("credential_gate/invalid_request");
        }
    }
    Ok(())
}

// ------------------------------------------------------------------ reading

fn surface(value: Option<&Value>) -> Result<Surface, &'static str> {
    match value.and_then(Value::as_str) {
        Some("cli") => Ok(Surface::Cli),
        Some("http") => Ok(Surface::Http),
        Some("mcp") => Ok(Surface::Mcp),
        Some("sdk") => Ok(Surface::Sdk),
        _ => Err("credential_gate/invalid_surface"),
    }
}

/// An identity is an object or `null`, and **nothing is read out of it**: the
/// kernel has no field for a name, a subject or a confirmation claim.
fn identity(value: Option<&Value>) -> Result<Option<Identity>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(rows)) => {
            refuse_permission_keys(rows)?;
            Ok(Some(Identity))
        }
        Some(_) => Err("credential_gate/invalid_identity"),
    }
}

/// One boolean off the object, and no value. An absent `rejected` is `false`:
/// "nothing has rejected it" is the honest default, and it is not a pass —
/// `decide` refuses that case too.
fn credential(value: Option<&Value>) -> Result<Option<Credential>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(rows)) => {
            refuse_permission_keys(rows)?;
            Ok(Some(Credential {
                rejected: flag(rows.get("rejected"), "credential_gate/invalid_credential")?,
            }))
        }
        Some(_) => Err("credential_gate/invalid_credential"),
    }
}

/// Two booleans off the object, and no host, URL or header value. An absent
/// `listener` is **not observed** — never "a listener is there".
fn origin(value: Option<&Value>) -> Result<Option<Origin>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(rows)) => {
            refuse_permission_keys(rows)?;
            Ok(Some(Origin {
                listener: match rows.get("listener") {
                    None | Some(Value::Null) => Listener::NotObserved,
                    Some(Value::String(word)) if word == "not_observed" => Listener::NotObserved,
                    Some(Value::String(word)) if word == "observed" => Listener::Observed,
                    Some(_) => return Err("credential_gate/invalid_origin"),
                },
                allowed: flag(rows.get("allowed"), "credential_gate/invalid_origin")?,
            }))
        }
        Some(_) => Err("credential_gate/invalid_origin"),
    }
}

/// A boolean, or absent. Never coerced from a string or a number.
fn flag(value: Option<&Value>, error: &'static str) -> Result<bool, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(flag)) => Ok(*flag),
        Some(_) => Err(error),
    }
}

// ----------------------------------------------------------------- rendering

/// The refusal names, in **one** place. Every one is **provisional** until the
/// user decides the public vocabulary.
fn refusal_name(refusal: Refusal) -> &'static str {
    match refusal {
        Refusal::IdentityUnconfirmed => "credential_gate/identity_unconfirmed",
        Refusal::CredentialAbsent => "credential_gate/credential_absent",
        Refusal::CredentialRejected => "credential_gate/credential_rejected",
        Refusal::OriginNotAllowed => "credential_gate/origin_not_allowed",
        Refusal::SurfaceHasNoListener => "credential_gate/surface_has_no_listener",
    }
}

fn fact_name(fact: Fact) -> &'static str {
    match fact {
        Fact::IdentityNotObserved => "identity_not_observed",
        Fact::IdentityStatedNotConfirmed => "identity_stated_not_confirmed",
        Fact::CredentialNotObserved => "credential_not_observed",
        Fact::CredentialStated => "credential_stated",
        Fact::OriginNotObserved => "origin_not_observed",
        Fact::ListenerNotObserved => "listener_not_observed",
        Fact::NoVerifierInThisTree => "no_verifier_in_this_tree",
    }
}

/// The answer, under the kernel's own names. Three keys and no fourth: there is
/// no action, no retry and no `permitted`, so there is nothing here for a
/// caller to replay or to restart from.
fn render(answer: &crate::credential_gate::Answer) -> Value {
    json!({
        "op": OP_NAME,
        "state": match answer.state {
            State::Refused => "refused",
            State::NotObserved => "not_observed",
        },
        "refusal": answer.refusal.map_or(Value::Null, |r| json!(refusal_name(r))),
        "facts": answer.facts.iter().map(|f| json!(fact_name(*f))).collect::<Vec<_>>(),
    })
}
