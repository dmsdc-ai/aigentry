//! D02–D04 — `"session-check"`: an **advisory** check of session evidence.
//!
//! Scope, stated before anything else: this module decides nothing and does
//! nothing. It reads a JSON description of what a caller *expected* and what it
//! *observed*, and answers whether the two agree. It never creates, delivers,
//! submits, reads, detaches or stops a session; it opens no connection, starts
//! no daemon, contacts no service and holds no credential. A `"matched"` answer
//! is not permission and is not a report that anything happened — in particular
//! `action: "create"` or `"stop"` describes the action the caller was *about to
//! consider*, never one this module performed or will perform.
//!
//! Nothing here actuates: no field of the payload becomes a path, a command, a
//! host to contact or a call to make. The payload is parsed into the types
//! [`SessionTarget`], [`AttemptRef`] and [`SessionRecord`] owned by
//! `session_client`, compared, and dropped.
//!
//! Errors are static tokens. A malformed payload is refused as
//! `"invalid_session_evidence"` with **no echo** of what the caller sent: not a
//! field name, not a value, not a length.

use serde_json::{json, Map, Value};

use crate::session_client::{
    AttemptRef, Machine, Readiness, Refusal, SessionRecord, SessionTarget,
};

/// Longest identifier accepted. Identifiers are names, not payloads; a bound
/// keeps a hostile description from growing this process.
const MAX_ID_LEN: usize = 256;

/// Largest exactly representable integer in the JSON these payloads come from.
/// A generation past this cannot round-trip, so it is not evidence.
const MAX_SAFE_INT: u64 = 9_007_199_254_740_991;

/// The one error this module reports for anything it cannot read.
const INVALID: &str = "invalid_session_evidence";

/// The six actions D02–D04 describe. Only `Deliver` and `Submit` write into a
/// session, and only they require readiness to have been established.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Action {
    Create,
    Deliver,
    Submit,
    Read,
    Detach,
    Stop,
}

impl Action {
    fn parse(text: &str) -> Option<Self> {
        Some(match text {
            "create" => Action::Create,
            "deliver" => Action::Deliver,
            "submit" => Action::Submit,
            "read" => Action::Read,
            "detach" => Action::Detach,
            "stop" => Action::Stop,
            _ => return None,
        })
    }

    /// D03-X: readiness is required only where input would be written.
    fn requires_ready(self) -> bool {
        matches!(self, Action::Deliver | Action::Submit)
    }
}

// ---------------------------------------------------------------------------
// strict parsing — every shape the caller may send, and nothing else
// ---------------------------------------------------------------------------

/// An object with exactly `keys` present, no more and no fewer.
///
/// Extra fields are refused rather than ignored: a field this module does not
/// understand may be the one the caller believed carried the condition.
fn exact_object<'a>(
    value: &'a Value,
    keys: &[&str],
) -> Result<&'a Map<String, Value>, &'static str> {
    let obj = value.as_object().ok_or(INVALID)?;
    if obj.len() != keys.len() || !keys.iter().all(|k| obj.contains_key(*k)) {
        return Err(INVALID);
    }
    Ok(obj)
}

/// A non-empty, length-bounded identifier string.
fn identifier(obj: &Map<String, Value>, key: &str) -> Result<String, &'static str> {
    let text = obj.get(key).and_then(Value::as_str).ok_or(INVALID)?;
    if text.is_empty() || text.len() > MAX_ID_LEN {
        return Err(INVALID);
    }
    Ok(text.to_string())
}

/// A positive, exactly representable generation. `0` is not a generation.
fn generation(obj: &Map<String, Value>) -> Result<u64, &'static str> {
    let value = obj.get("generation").ok_or(INVALID)?;
    // Rejects floats, strings and negatives: only a true unsigned integer here.
    let n = value.as_u64().ok_or(INVALID)?;
    if n == 0 || n > MAX_SAFE_INT {
        return Err(INVALID);
    }
    Ok(n)
}

/// The four fields that address one session.
fn target(obj: &Map<String, Value>) -> Result<SessionTarget, &'static str> {
    Ok(SessionTarget {
        host: identifier(obj, "host")?,
        machine: Machine(identifier(obj, "machine")?),
        session_id: identifier(obj, "session_id")?,
        generation: generation(obj)?,
    })
}

/// The two fields that name the attempt on whose behalf the caller acts.
fn attempt(obj: &Map<String, Value>) -> Result<AttemptRef, &'static str> {
    Ok(AttemptRef {
        task: identifier(obj, "task")?,
        attempt: identifier(obj, "attempt")?,
    })
}

fn readiness(obj: &Map<String, Value>) -> Result<Readiness, &'static str> {
    match obj.get("ready").and_then(Value::as_str).ok_or(INVALID)? {
        "ready" => Ok(Readiness::Ready),
        "not_ready" => Ok(Readiness::NotReady),
        "unknown" => Ok(Readiness::Unknown),
        _ => Err(INVALID),
    }
}

// ---------------------------------------------------------------------------
// the shared comparison
// ---------------------------------------------------------------------------

/// Does `record` describe exactly the session `expected`, created for exactly
/// `attempt`, and usable for the action in question?
///
/// Shared so that every caller asks the same question in the same order. The
/// order matters: a reply is only evidence about the session it describes, so
/// *where* it came from is settled before anything is read out of it, and the
/// mismatch is named precisely rather than collapsed into one refusal.
///
/// 1. a different host or machine — the coarsest locus — is `MachineMismatch`;
/// 2. a different id on the right machine is `NotOwned`;
/// 3. the same id at another generation is `GenerationMismatch`: the name
///    survived a restart but the session behind it did not (D03-X);
/// 4. a missing or different `created_for` is `NotOwned` — the caller has no
///    ownership evidence for this session (D04-X);
/// 5. a protected session is never a target, with or without ownership;
/// 6. readiness, and only for the actions that would write (D03-X).
///
/// `Ok(())` means the evidence agrees. It is not permission.
pub(crate) fn check_record(
    expected: &SessionTarget,
    attempt: &AttemptRef,
    record: &SessionRecord,
    require_ready: bool,
) -> Result<(), Refusal> {
    let seen = &record.target;
    if seen.host != expected.host || seen.machine != expected.machine {
        return Err(Refusal::MachineMismatch);
    }
    if seen.session_id != expected.session_id {
        return Err(Refusal::NotOwned);
    }
    if seen.generation != expected.generation {
        return Err(Refusal::GenerationMismatch);
    }
    match &record.created_for {
        Some(owner) if owner == attempt => {}
        // Missing or someone else's: no ownership evidence either way.
        _ => return Err(Refusal::NotOwned),
    }
    if record.protected {
        return Err(Refusal::ProtectedSession);
    }
    if require_ready && record.ready != Readiness::Ready {
        return Err(Refusal::ReadinessUnknown);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// the route
// ---------------------------------------------------------------------------

/// `"session-check"` — compare expected session evidence against observed.
///
/// Answers exactly one of:
/// * `{"status":"matched"}` — every relevant fact agrees;
/// * `{"status":"unknown","reason":"identity_unconfirmed"}` — `observed` was
///   `null`, so the session's identity, and therefore its protection state,
///   was never confirmed. Absence of a record is never a match and never a
///   refusal: it is the third answer, kept separate on purpose;
/// * `{"status":"refused","reason":<code>}` — a named mismatch.
///
/// No branch performs, schedules or retries anything, and no answer carries a
/// fragment of the payload.
pub(crate) fn dispatch(payload: &Value) -> Result<Value, &'static str> {
    let root = exact_object(payload, &["action", "expected", "observed"])?;

    let action = root
        .get("action")
        .and_then(Value::as_str)
        .and_then(Action::parse)
        .ok_or(INVALID)?;

    let expected_obj = exact_object(
        root.get("expected").ok_or(INVALID)?,
        &[
            "task",
            "attempt",
            "host",
            "machine",
            "session_id",
            "generation",
        ],
    )?;
    let expected = target(expected_obj)?;
    let attempt_ref = attempt(expected_obj)?;

    // `observed: null` is a first-class answer, not a missing field.
    let observed_value = root.get("observed").ok_or(INVALID)?;
    if observed_value.is_null() {
        return Ok(json!({ "status": "unknown", "reason": "identity_unconfirmed" }));
    }

    let observed_obj = exact_object(
        observed_value,
        &[
            "task",
            "attempt",
            "host",
            "machine",
            "session_id",
            "generation",
            "protected",
            "ready",
        ],
    )?;
    let record = SessionRecord {
        target: target(observed_obj)?,
        created_for: Some(attempt(observed_obj)?),
        protected: observed_obj
            .get("protected")
            .and_then(Value::as_bool)
            .ok_or(INVALID)?,
        ready: readiness(observed_obj)?,
    };

    match check_record(&expected, &attempt_ref, &record, action.requires_ready()) {
        Ok(()) => Ok(json!({ "status": "matched" })),
        Err(refusal) => Ok(json!({ "status": "refused", "reason": refusal.code() })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ACTIONS: [&str; 6] = ["create", "deliver", "submit", "read", "detach", "stop"];

    /// The six expected fields, all agreeing with [`observed`] below.
    fn expected() -> Value {
        json!({
            "task": "1384", "attempt": "a1", "host": "h1",
            "machine": "m1", "session_id": "s1", "generation": 3
        })
    }

    fn observed() -> Value {
        json!({
            "task": "1384", "attempt": "a1", "host": "h1",
            "machine": "m1", "session_id": "s1", "generation": 3,
            "protected": false, "ready": "ready"
        })
    }

    fn call(action: &str, expected: Value, observed: Value) -> Result<Value, &'static str> {
        dispatch(&json!({ "action": action, "expected": expected, "observed": observed }))
    }

    fn matched() -> Value {
        json!({ "status": "matched" })
    }

    fn refused(reason: &str) -> Value {
        json!({ "status": "refused", "reason": reason })
    }

    /// Replace one member of an object, keeping the rest.
    fn with(base: Value, key: &str, value: Value) -> Value {
        let mut obj = base.as_object().unwrap().clone();
        obj.insert(key.to_string(), value);
        Value::Object(obj)
    }

    /// Remove one member.
    fn without(base: Value, key: &str) -> Value {
        let mut obj = base.as_object().unwrap().clone();
        obj.remove(key);
        Value::Object(obj)
    }

    // ── the positive case, for every action ────────────────────────────────

    #[test]
    fn exact_evidence_matches_for_every_action() {
        for action in ACTIONS {
            assert_eq!(
                call(action, expected(), observed()),
                Ok(matched()),
                "{action}"
            );
        }
    }

    // ── negative controls: wrong attempt ───────────────────────────────────

    #[test]
    fn a_different_attempt_of_the_same_task_is_not_owned() {
        // C07-B: another attempt is another scope, re-checked from scratch.
        let seen = with(observed(), "attempt", json!("a2"));
        for action in ACTIONS {
            assert_eq!(
                call(action, expected(), seen.clone()),
                Ok(refused("not_owned")),
                "{action}"
            );
        }
    }

    #[test]
    fn a_different_task_is_not_owned() {
        let seen = with(observed(), "task", json!("9999"));
        assert_eq!(call("read", expected(), seen), Ok(refused("not_owned")));
    }

    #[test]
    fn a_missing_created_for_is_not_owned() {
        // Not reachable through the JSON route — `observed` always carries the
        // pair — so the shared function is asked directly. A server that
        // recorded no creator is no ownership evidence either way (D04-X).
        let target = SessionTarget {
            host: "h1".into(),
            machine: Machine("m1".into()),
            session_id: "s1".into(),
            generation: 3,
        };
        let attempt = AttemptRef {
            task: "1384".into(),
            attempt: "a1".into(),
        };
        let record = SessionRecord {
            target: target.clone(),
            created_for: None,
            protected: false,
            ready: Readiness::Ready,
        };
        assert_eq!(
            check_record(&target, &attempt, &record, false),
            Err(Refusal::NotOwned)
        );
    }

    // ── negative controls: changed ownership / identity ───────────────────

    #[test]
    fn the_same_id_at_another_generation_is_a_generation_mismatch() {
        // D03-X: the name survived a restart, the session behind it did not.
        let seen = with(observed(), "generation", json!(4));
        for action in ACTIONS {
            assert_eq!(
                call(action, expected(), seen.clone()),
                Ok(refused("generation_mismatch")),
                "{action}"
            );
        }
    }

    #[test]
    fn another_host_or_machine_is_a_machine_mismatch() {
        for key in ["host", "machine"] {
            let seen = with(observed(), key, json!("other"));
            assert_eq!(
                call("read", expected(), seen),
                Ok(refused("machine_mismatch")),
                "{key}"
            );
        }
    }

    #[test]
    fn another_session_id_on_the_right_machine_is_not_owned() {
        let seen = with(observed(), "session_id", json!("s2"));
        assert_eq!(call("read", expected(), seen), Ok(refused("not_owned")));
    }

    // ── protection and readiness ──────────────────────────────────────────

    #[test]
    fn a_protected_session_is_refused_for_every_action() {
        // D04 boundary: a controller, an ancestor or the user's own work is
        // never a target — ownership evidence does not unlock it.
        let seen = with(observed(), "protected", json!(true));
        for action in ACTIONS {
            assert_eq!(
                call(action, expected(), seen.clone()),
                Ok(refused("protected_session")),
                "{action}"
            );
        }
    }

    #[test]
    fn readiness_is_required_only_where_input_would_be_written() {
        // D03-X: `not_ready` and `unknown` both fail, and neither becomes yes.
        for state in ["not_ready", "unknown"] {
            let seen = with(observed(), "ready", json!(state));
            for action in ["deliver", "submit"] {
                assert_eq!(
                    call(action, expected(), seen.clone()),
                    Ok(refused("readiness_unknown")),
                    "{action}/{state}"
                );
            }
            // The non-writing actions do not depend on readiness at all.
            for action in ["create", "read", "detach", "stop"] {
                assert_eq!(
                    call(action, expected(), seen.clone()),
                    Ok(matched()),
                    "{action}/{state}"
                );
            }
        }
    }

    // ── the third answer: no record at all ────────────────────────────────

    #[test]
    fn a_null_observation_is_unknown_not_matched_and_not_refused() {
        for action in ACTIONS {
            assert_eq!(
                call(action, expected(), Value::Null),
                Ok(json!({ "status": "unknown", "reason": "identity_unconfirmed" })),
                "{action}"
            );
        }
    }

    /// A refusal and an unconfirmed identity must stay distinguishable: a
    /// caller that cannot tell "not allowed" from "not sure" will treat one as
    /// the other.
    #[test]
    fn unknown_is_never_spelled_like_a_refusal() {
        let unknown = call("read", expected(), Value::Null).unwrap();
        assert_eq!(unknown["status"], "unknown");
        assert_ne!(unknown["status"], "refused");
        let refusal = call(
            "read",
            expected(),
            with(observed(), "protected", json!(true)),
        )
        .unwrap();
        assert_eq!(refusal["status"], "refused");
    }

    // ── negative controls: malformed ──────────────────────────────────────

    #[test]
    fn an_unknown_or_mistyped_action_is_refused() {
        for bad in [
            json!("CREATE"),
            json!("resume"),
            json!(""),
            json!(1),
            Value::Null,
        ] {
            let p = json!({ "action": bad, "expected": expected(), "observed": observed() });
            assert_eq!(dispatch(&p), Err(INVALID), "{bad:?}");
        }
    }

    #[test]
    fn an_extra_field_is_refused_rather_than_ignored() {
        // A field this module does not understand may be the one the caller
        // believed carried the condition.
        let mut root = json!({ "action": "read", "expected": expected(), "observed": observed() });
        root.as_object_mut()
            .unwrap()
            .insert("force".into(), json!(true));
        assert_eq!(dispatch(&root), Err(INVALID));

        assert_eq!(
            call("read", with(expected(), "extra", json!(1)), observed()),
            Err(INVALID)
        );
        assert_eq!(
            call("read", expected(), with(observed(), "extra", json!(1))),
            Err(INVALID)
        );
    }

    #[test]
    fn a_missing_field_is_refused() {
        for key in ["action", "expected", "observed"] {
            let root = without(
                json!({ "action": "read", "expected": expected(), "observed": observed() }),
                key,
            );
            assert_eq!(dispatch(&root), Err(INVALID), "root/{key}");
        }
        for key in [
            "task",
            "attempt",
            "host",
            "machine",
            "session_id",
            "generation",
        ] {
            assert_eq!(
                call("read", without(expected(), key), observed()),
                Err(INVALID),
                "exp/{key}"
            );
        }
        for key in [
            "task",
            "attempt",
            "host",
            "machine",
            "session_id",
            "generation",
            "protected",
            "ready",
        ] {
            assert_eq!(
                call("read", expected(), without(observed(), key)),
                Err(INVALID),
                "obs/{key}"
            );
        }
    }

    #[test]
    fn identifiers_must_be_non_empty_bounded_strings() {
        let long = "x".repeat(MAX_ID_LEN + 1);
        for key in ["task", "attempt", "host", "machine", "session_id"] {
            for bad in [
                json!(""),
                json!(long.clone()),
                json!(1),
                json!(null),
                json!(["s"]),
            ] {
                assert_eq!(
                    call("read", with(expected(), key, bad.clone()), observed()),
                    Err(INVALID),
                    "exp/{key}/{bad:?}"
                );
                assert_eq!(
                    call("read", expected(), with(observed(), key, bad.clone())),
                    Err(INVALID),
                    "obs/{key}/{bad:?}"
                );
            }
        }
        // The bound itself is inclusive: exactly MAX_ID_LEN is still a name.
        let edge = "x".repeat(MAX_ID_LEN);
        let e = with(
            with(expected(), "host", json!(edge.clone())),
            "generation",
            json!(3),
        );
        let o = with(
            with(observed(), "host", json!(edge)),
            "generation",
            json!(3),
        );
        assert_eq!(call("read", e, o), Ok(matched()));
    }

    #[test]
    fn generation_must_be_a_positive_safe_integer() {
        let bad = [
            json!(0),                // not a generation
            json!(-1),               // negative
            json!(3.5),              // not an integer
            json!("3"),              // not a number
            json!(MAX_SAFE_INT + 1), // cannot round-trip
            Value::Null,
        ];
        for b in bad {
            assert_eq!(
                call(
                    "read",
                    with(expected(), "generation", b.clone()),
                    observed()
                ),
                Err(INVALID),
                "exp/{b:?}"
            );
            assert_eq!(
                call(
                    "read",
                    expected(),
                    with(observed(), "generation", b.clone())
                ),
                Err(INVALID),
                "obs/{b:?}"
            );
        }
        // The largest exactly representable generation is still evidence.
        let e = with(expected(), "generation", json!(MAX_SAFE_INT));
        let o = with(observed(), "generation", json!(MAX_SAFE_INT));
        assert_eq!(call("read", e, o), Ok(matched()));
    }

    #[test]
    fn protected_and_ready_must_have_their_exact_types() {
        for b in [json!("true"), json!(1), Value::Null] {
            assert_eq!(
                call("read", expected(), with(observed(), "protected", b.clone())),
                Err(INVALID),
                "protected/{b:?}"
            );
        }
        for b in [json!("Ready"), json!("yes"), json!(true), Value::Null] {
            assert_eq!(
                call("read", expected(), with(observed(), "ready", b.clone())),
                Err(INVALID),
                "ready/{b:?}"
            );
        }
    }

    #[test]
    fn a_payload_that_is_not_an_object_is_refused() {
        for p in [json!(null), json!(1), json!("read"), json!([]), json!(true)] {
            assert_eq!(dispatch(&p), Err(INVALID), "{p:?}");
        }
        for p in [json!(1), json!("x"), json!([])] {
            assert_eq!(
                call("read", p.clone(), observed()),
                Err(INVALID),
                "exp/{p:?}"
            );
            // `observed` accepts null as a real answer, but nothing else odd.
            assert_eq!(
                call("read", expected(), p.clone()),
                Err(INVALID),
                "obs/{p:?}"
            );
        }
    }

    // ── what the answers must never contain or imply ──────────────────────

    #[test]
    fn no_answer_echoes_any_part_of_the_payload() {
        // Distinctive values that would be visible if anything were echoed.
        let e = with(
            with(expected(), "session_id", json!("SECRET-ID")),
            "host",
            json!("SECRET-HOST"),
        );
        let o = with(
            with(observed(), "session_id", json!("OTHER-ID")),
            "host",
            json!("SECRET-HOST"),
        );
        let answers = [
            call("read", e.clone(), o).unwrap(),
            call("read", e.clone(), Value::Null).unwrap(),
            call(
                "submit",
                e.clone(),
                with(observed(), "ready", json!("unknown")),
            )
            .unwrap(),
        ];
        for a in answers {
            let text = a.to_string();
            for leak in ["SECRET-ID", "SECRET-HOST", "OTHER-ID", "1384", "a1"] {
                assert!(!text.contains(leak), "answer {text} leaked {leak}");
            }
            // Only the two agreed keys, never a third carrying detail.
            let keys: Vec<&str> = a.as_object().unwrap().keys().map(String::as_str).collect();
            assert!(
                keys == ["status"] || keys == ["reason", "status"],
                "keys {keys:?}"
            );
        }
    }

    #[test]
    fn the_error_token_is_the_same_for_every_malformed_shape() {
        // One static token, so no refusal can be told apart by its text.
        let shapes = [
            json!({}),
            json!({ "action": "read" }),
            json!({ "action": "nope", "expected": expected(), "observed": observed() }),
            json!({ "action": "read", "expected": {}, "observed": observed() }),
        ];
        for s in shapes {
            assert_eq!(dispatch(&s), Err("invalid_session_evidence"), "{s}");
        }
    }

    /// The answer for `create` and `stop` must be the same *kind* of statement
    /// as for a read: evidence agreed, nothing was done. Nothing in this module
    /// starts, contacts or ends a session, so no answer may read as a receipt.
    #[test]
    fn create_and_stop_report_evidence_only_never_an_action() {
        for action in ["create", "stop"] {
            let answer = call(action, expected(), observed()).unwrap();
            assert_eq!(answer, matched(), "{action} answers about evidence only");
            let text = answer.to_string();
            for word in [
                "created", "started", "stopped", "sent", "ok", "done", "receipt",
            ] {
                assert!(
                    !text.contains(word),
                    "{action} answer {text} reads like a receipt"
                );
            }
        }
    }

    /// Calling twice with the same evidence gives the same answer: the check is
    /// pure, holds no state between calls and never retries anything.
    #[test]
    fn the_check_is_pure_and_repeatable() {
        for action in ACTIONS {
            let first = call(action, expected(), observed());
            let second = call(action, expected(), observed());
            assert_eq!(first, second, "{action}");
            let refused_once = call(
                action,
                expected(),
                with(observed(), "protected", json!(true)),
            );
            let refused_twice = call(
                action,
                expected(),
                with(observed(), "protected", json!(true)),
            );
            assert_eq!(refused_once, refused_twice, "{action} refusal");
        }
    }

    /// Every refusal this route can produce comes from `Refusal::code()`, so a
    /// caller matching on the token sees the module's own vocabulary.
    #[test]
    fn refusal_reasons_are_the_shared_codes() {
        let cases = [
            (
                with(observed(), "host", json!("other")),
                Refusal::MachineMismatch,
            ),
            (
                with(observed(), "machine", json!("other")),
                Refusal::MachineMismatch,
            ),
            (
                with(observed(), "session_id", json!("s2")),
                Refusal::NotOwned,
            ),
            (
                with(observed(), "generation", json!(9)),
                Refusal::GenerationMismatch,
            ),
            (with(observed(), "attempt", json!("a2")), Refusal::NotOwned),
            (
                with(observed(), "protected", json!(true)),
                Refusal::ProtectedSession,
            ),
        ];
        for (seen, expect) in cases {
            let answer = call("read", expected(), seen).unwrap();
            assert_eq!(answer["reason"], expect.code(), "{answer}");
        }
        let unready = call(
            "submit",
            expected(),
            with(observed(), "ready", json!("unknown")),
        );
        assert_eq!(unready.unwrap()["reason"], Refusal::ReadinessUnknown.code());
    }
}
