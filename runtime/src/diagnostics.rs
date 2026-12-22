//! Offline diagnostics judgement for A06 (installation / usability facts),
//! A08 (reason and exit expression) and B03 (`status` / `doctor` verdicts).
//!
//! This module only judges facts it is handed. It runs no probe, reads no file,
//! opens no connection, writes no configuration and keeps no cache: one call is
//! one observation of one moment, exactly as A06 requires.
//!
//! The rules below are characterized from the staged HUB 0.2.0 source
//! (`lib/registry.js` EXIT/COMPONENTS, `lib/commands.js` `componentCheck`,
//! `versionCheck`, `doctorExitCode` and the `doctor --timeout` parse), recorded in
//! `evidence/CH-hub-baseline.json`:
//!
//! * `doctor` is 1 when a required fact is `missing` or `broken`, otherwise 7 when
//!   a required fact is `unknown`, otherwise 0 — a failure outranks an unknown.
//! * `unsupported-os` is neither a failure state nor an unknown, on any component.
//! * optional components never decide the required verdict.
//! * `status` is read-only and always exits 0.
//! * `--timeout` is `/^\d+$/` and 1–60000 ms; outside that, `doctor` exits 2 and
//!   runs no check at all.

use serde_json::{json, Value};

/// Exit codes, as frozen in HUB `registry.js` EXIT. No code is invented here.
const EXIT_OK: u64 = 0;
const EXIT_FAILED: u64 = 1;
const EXIT_USAGE: u64 = 2;
const EXIT_INCONCLUSIVE: u64 = 7;

/// `doctor --timeout` window (HUB `commands.js`: `budgetMs >= 1 && <= MAX_BUDGET_MS`).
const MIN_TIMEOUT_MS: u64 = 1;
const MAX_TIMEOUT_MS: u64 = 60_000;

/// States that fail a required check (HUB `FAIL_STATES`).
const FAIL_STATES: [&str; 2] = ["missing", "broken"];
const UNKNOWN_STATE: &str = "unknown";

/// Internal entry point.
///
/// `op` is currently only `"diagnose"`. The payload is
/// `{"components":[…], "timeoutMs": <optional>}`; the answer is
/// `{"components":[…], "statusExit": 0, "doctorExit": <code>}`.
///
/// An `Err` means the request itself could not be understood — a verdict is never
/// fabricated for an unparseable request.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    if op != "diagnose" {
        return Err("unsupported op");
    }
    let payload = payload.as_object().ok_or("payload must be an object")?;
    let items = payload
        .get("components")
        .and_then(Value::as_array)
        .ok_or("payload.components must be an array")?;
    if items.iter().any(|c| !c.is_object()) {
        return Err("payload.components entries must be objects");
    }

    // A usage error is settled before anything is observed: on a bad budget the
    // baseline exits 2 without running a single check, so no component is judged.
    if timeout_ms(payload.get("timeoutMs")).is_err() {
        return Ok(verdict(Vec::new(), EXIT_USAGE));
    }

    let components: Vec<Value> = items.iter().map(judge).collect();
    let exit = doctor_exit(&components);
    Ok(verdict(components, exit))
}

fn verdict(components: Vec<Value>, doctor_exit: u64) -> Value {
    // `status` is a read-only view: it reports the same facts and always exits 0.
    json!({ "components": components, "statusExit": EXIT_OK, "doctorExit": doctor_exit })
}

/// `None` = not given (the budget is optional); `Err` = outside the accepted window.
fn timeout_ms(given: Option<&Value>) -> Result<Option<u64>, ()> {
    let value = match given {
        None | Some(Value::Null) => return Ok(None),
        Some(v) => v,
    };
    let ms = match value {
        Value::Number(n) => n.as_u64().ok_or(())?,
        // The CLI flag arrives as text and is parsed with /^\d+$/: ASCII digits
        // only, so "0001" is 1 while "", " 5", "+1", "1e3" and "1.5" are refused.
        Value::String(s) if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) => {
            s.parse::<u64>().map_err(|_| ())?
        }
        _ => return Err(()),
    };
    if (MIN_TIMEOUT_MS..=MAX_TIMEOUT_MS).contains(&ms) {
        Ok(Some(ms))
    } else {
        Err(())
    }
}

/// Every fact about one component, each measured independently of the others.
fn judge(component: &Value) -> Value {
    // Wave33bReview: `required` was the one flag flattened to a bool, so an
    // absent one read as "optional" — the weaker negative, asserted of a
    // component nobody called optional. It is an `Option<bool>` like every
    // other flag now, and an unmeasured one answers the unknown state the op
    // already has rather than a requirement nobody stated.
    let required = flag(component, "required");
    let installed = flag(component, "installed");
    let supported = flag(component, "supported");
    let on_path = flag(component, "onPath");
    let hub_route = flag(component, "hubRoute");
    let reported = component.get("status").and_then(Value::as_str);
    let version = text(component, "version");
    let path_version = text(component, "pathVersion");

    let (status, reason) = install_state(required, installed, supported, reported);
    let (version_state, version_reason) = version_state(status, &version, &path_version);

    json!({
        "name": component.get("name").cloned().unwrap_or(Value::Null),
        "required": option_bool(required),
        "installed": option_bool(installed),
        "onPath": option_bool(on_path),
        "hubRoute": option_bool(hub_route),
        "supported": option_bool(supported),
        "status": status,
        "reason": reason,
        "version": option_text(&version),
        "pathVersion": option_text(&path_version),
        "versionState": version_state,
        "versionReason": version_reason,
    })
}

/// The install fact, in the order HUB `componentCheck` applies it.
fn install_state(
    required: Option<bool>,
    installed: Option<bool>,
    supported: Option<bool>,
    reported: Option<&str>,
) -> (&'static str, String) {
    // Platform support is decided first, and it carries the install fact with it:
    // an unsupported platform never erases the observation that a package is there.
    if supported == Some(false) {
        return (
            "unsupported-os",
            format!(
                "this platform is not supported; installed={} is reported independently",
                describe(installed)
            ),
        );
    }
    if supported.is_none() {
        return (
            UNKNOWN_STATE,
            format!(
                "platform support was not measured; installed={} is reported independently",
                describe(installed)
            ),
        );
    }
    if reported == Some("broken") {
        return (
            "broken",
            "the installed copy was observed broken".to_string(),
        );
    }
    if installed == Some(false) || reported == Some("missing") {
        return match required {
            Some(true) => (
                "missing",
                "a required component is not installed".to_string(),
            ),
            Some(false) => (
                "unavailable",
                "an optional component is not installed".to_string(),
            ),
            // Not installed, and whether that matters was never measured.
            // Neither sentence above can be said, so neither is: the reason
            // names the missing fact so a caller can state it.
            None => (
                UNKNOWN_STATE,
                "the component is not installed, but whether it is required \
                 was not measured"
                    .to_string(),
            ),
        };
    }
    if installed.is_none() {
        return (
            UNKNOWN_STATE,
            "the install state was not measured".to_string(),
        );
    }
    match reported {
        Some("ok") => (
            "ok",
            "installed and observed usable at this moment".to_string(),
        ),
        // Nothing unmeasured is promoted to ready.
        _ => (
            UNKNOWN_STATE,
            "the component state was not measured; it is not treated as ready".to_string(),
        ),
    }
}

/// The version fact, kept apart from the install fact (HUB `versionCheck`).
///
/// It is only judged where there is a usable copy to judge: with no install
/// confirmed, or no supported platform, the version is skipped rather than
/// counted as an unknown that would make `doctor` inconclusive by itself.
fn version_state(status: &str, version: &Fact, path_version: &Fact) -> (&'static str, String) {
    // A disagreement between two observed sources is a fact of its own (A06-X):
    // it is reported whatever the install state says, and it never settles
    // compatibility. It is checked before the install state so that an unknown or
    // failed install cannot hide it.
    if let (Fact::Known(pkg), Fact::Known(path)) = (version, path_version) {
        if pkg != path {
            return (
                "skew",
                format!(
                    "the PATH copy {path} differs from the package copy {pkg}; \
                     which one runs and whether they are compatible is not verified here"
                ),
            );
        }
    }
    if status != "ok" {
        return (
            "skipped",
            format!("no confirmed install to compare a version against (install state: {status})"),
        );
    }
    match (version, path_version) {
        // Neither source was part of this request: nothing was skipped over.
        (Fact::Absent, Fact::Absent) => (
            "skipped",
            "no version observation was requested for this component".to_string(),
        ),
        // At least one source was looked at and could not be resolved.
        (Fact::Unmeasured, _) | (_, Fact::Unmeasured) => (
            UNKNOWN_STATE,
            "a version was looked for but could not be read".to_string(),
        ),
        (Fact::Known(pkg), Fact::Known(_)) => ("ok", format!("both observed sources report {pkg}")),
        (Fact::Known(pkg), Fact::Absent) => (
            "ok",
            format!("one source reports {pkg}; no PATH copy was looked at to compare"),
        ),
        (Fact::Absent, Fact::Known(path)) => (
            "ok",
            format!("one source reports {path}; no package copy was looked at to compare"),
        ),
    }
}

/// `doctor`'s verdict: a required failure outranks a required unknown; an optional
/// component and an unsupported platform never decide it.
fn doctor_exit(components: &[Value]) -> u64 {
    let required_states = |c: &Value| -> Vec<String> {
        match c["required"].as_bool() {
            // Stated required: its own states decide, as before.
            Some(true) => ["status", "versionState"]
                .iter()
                .filter_map(|k| c[*k].as_str().map(str::to_string))
                .collect(),
            // Stated optional: never decides doctor, as before.
            Some(false) => Vec::new(),
            // **Unstated** (Wave33bReview): a component whose requirement was
            // never measured cannot make the run clean, and cannot fail it
            // either — a failure would assert a requirement nobody stated. It
            // contributes exactly one unknown, so the verdict is inconclusive
            // rather than `ok`. This is the other half of the `required` fix:
            // flattening it to `false` here would have hidden the component
            // from the verdict altogether.
            None => vec![UNKNOWN_STATE.to_string()],
        }
    };
    let states: Vec<String> = components.iter().flat_map(required_states).collect();
    if states.iter().any(|s| FAIL_STATES.contains(&s.as_str())) {
        EXIT_FAILED
    } else if states.iter().any(|s| s == UNKNOWN_STATE) {
        EXIT_INCONCLUSIVE
    } else {
        EXIT_OK
    }
}

/// A textual observation. `Absent` (no such key) and `Unmeasured` (the key is
/// there but holds nothing readable) are deliberately different: the first was
/// never part of the request, the second was looked at and did not resolve.
#[derive(Debug, PartialEq, Eq)]
enum Fact {
    Absent,
    Unmeasured,
    Known(String),
}

fn flag(component: &Value, key: &str) -> Option<bool> {
    component.get(key).and_then(Value::as_bool)
}

fn text(component: &Value, key: &str) -> Fact {
    match component.get(key) {
        None => Fact::Absent,
        Some(Value::String(s)) if !s.is_empty() => Fact::Known(s.clone()),
        Some(_) => Fact::Unmeasured,
    }
}

fn option_bool(value: Option<bool>) -> Value {
    value.map_or(Value::Null, Value::Bool)
}

fn option_text(value: &Fact) -> Value {
    match value {
        Fact::Known(s) => Value::String(s.clone()),
        _ => Value::Null,
    }
}

/// `true` / `false` / `unmeasured` — an unmeasured fact is never printed as `false`.
fn describe(value: Option<bool>) -> &'static str {
    match value {
        Some(true) => "true",
        Some(false) => "false",
        None => "unmeasured",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// One component entry, so the cases below only state the fields they are about.
    /// `required` is an `Option` so a case can state it **absent**: `None`
    /// leaves the key off the component entirely, which is the shape the
    /// review found unreachable from here (Wave33bReview, `:311`).
    fn comp(name: &str, required: Option<bool>, extra: Value) -> Value {
        let mut c = json!({
            "name": name, "installed": true, "onPath": false, "supported": true,
            "hubRoute": true, "status": "ok"
        });
        if let (Some(obj), Some(required)) = (c.as_object_mut(), required) {
            obj.insert("required".to_string(), json!(required));
        }
        if let (Some(obj), Some(ex)) = (c.as_object_mut(), extra.as_object()) {
            for (k, v) in ex {
                obj.insert(k.clone(), v.clone());
            }
        }
        c
    }

    fn diagnose(payload: Value) -> Value {
        dispatch("diagnose", &payload).expect("diagnose must be supported")
    }

    fn doctor_exit(components: Vec<Value>) -> Value {
        diagnose(json!({ "components": components }))["doctorExit"].clone()
    }

    /// B03-N base rule, as characterized on HUB 0.2.0 `doctorExitCode`:
    /// a required component whose status is `unknown` is inconclusive (7), never ready,
    /// and the read-only status view still exits 0.
    #[test]
    fn required_unknown_is_inconclusive_and_status_is_zero() {
        let payload = json!({
            "components": [{
                "name": "telepty", "installed": true, "onPath": false, "supported": true,
                "hubRoute": true, "required": true, "status": "unknown",
                "version": "x", "pathVersion": "y"
            }],
            "timeoutMs": 1
        });
        let out = dispatch("diagnose", &payload).expect("diagnose must be supported");
        assert_eq!(
            out["statusExit"],
            json!(0),
            "status is read-only and always exits 0"
        );
        assert_eq!(
            out["doctorExit"],
            json!(7),
            "required unknown => INCONCLUSIVE"
        );
        assert_eq!(
            out["components"][0]["status"],
            json!("unknown"),
            "unknown must be preserved"
        );
    }

    // ── B03: doctor precedence, as characterized on doctorExitCode ───────────

    /// B03-N: a required FAIL state outranks a required unknown (1 before 7),
    /// in either input order.
    #[test]
    fn required_fail_outranks_required_unknown() {
        for fail in ["missing", "broken"] {
            let failing = comp(
                "devkit",
                Some(true),
                json!({ "status": fail, "installed": fail != "missing" }),
            );
            let unknown = comp("brain", Some(true), json!({ "status": "unknown" }));
            assert_eq!(
                doctor_exit(vec![unknown.clone(), failing.clone()]),
                json!(1),
                "required {fail} must win over required unknown"
            );
            assert_eq!(
                doctor_exit(vec![failing, unknown]),
                json!(1),
                "order must not matter"
            );
        }
    }

    /// B03-X: an optional component on its own never fails the required verdict —
    /// not when unsupported, not when missing, not when unknown.
    #[test]
    fn optional_components_never_fail_doctor() {
        for status in ["missing", "broken", "unknown", "ok"] {
            let c = comp(
                "logger",
                Some(false),
                json!({ "status": status, "installed": status == "ok" }),
            );
            assert_eq!(
                doctor_exit(vec![c]),
                json!(0),
                "optional {status} must not fail doctor"
            );
        }
        let unsupported = comp("aterm", Some(false), json!({ "supported": false }));
        assert_eq!(
            doctor_exit(vec![unsupported]),
            json!(0),
            "optional unsupported must not fail doctor"
        );
    }

    /// B03-X: `unsupported-os` is neither a FAIL state nor unknown in HUB 0.2.0,
    /// even on a required component — the characterized baseline returns 0.
    #[test]
    fn required_unsupported_os_is_not_a_failure() {
        let c = comp("telepty", Some(true), json!({ "supported": false }));
        let out = diagnose(json!({ "components": [c] }));
        assert_eq!(out["components"][0]["status"], json!("unsupported-os"));
        assert_eq!(
            out["doctorExit"],
            json!(0),
            "unsupported-os is not in FAIL_STATES and is not unknown"
        );
    }

    /// B03-N: a clean required set is 0, and `status` stays 0 even when doctor fails.
    #[test]
    fn status_exit_is_always_zero() {
        let clean = vec![comp("telepty", Some(true), json!({}))];
        let out_clean = diagnose(json!({ "components": clean }));
        assert_eq!(out_clean["doctorExit"], json!(0));
        assert_eq!(out_clean["statusExit"], json!(0));

        let broken = vec![comp("brain", Some(true), json!({ "status": "broken" }))];
        let out_broken = diagnose(json!({ "components": broken }));
        assert_eq!(out_broken["doctorExit"], json!(1));
        assert_eq!(
            out_broken["statusExit"],
            json!(0),
            "status is read-only and always exits 0"
        );
    }

    /// B03: multiple results keep the declared source order.
    #[test]
    fn component_order_is_preserved() {
        let input = vec![
            comp("telepty", Some(true), json!({})),
            comp("devkit", Some(true), json!({})),
            comp("brain", Some(true), json!({})),
        ];
        let out = diagnose(json!({ "components": input }));
        let names: Vec<&str> = out["components"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["telepty", "devkit", "brain"]);
    }

    // ── A06: independent facts ───────────────────────────────────────────────

    /// A06-N: installed, not on PATH, and reachable through the hub route hold
    /// together — none of the three is derived from another.
    #[test]
    fn install_path_and_hub_route_are_independent() {
        let c = comp(
            "telepty",
            Some(true),
            json!({ "installed": true, "onPath": false, "hubRoute": true }),
        );
        let out = diagnose(json!({ "components": [c] }));
        let got = &out["components"][0];
        assert_eq!(got["installed"], json!(true));
        assert_eq!(got["onPath"], json!(false));
        assert_eq!(got["hubRoute"], json!(true));
        assert_eq!(
            got["status"],
            json!("ok"),
            "not being on PATH is not a missing install"
        );
        assert_eq!(out["doctorExit"], json!(0));
    }

    /// A06: a component with no own CLI but a hub sub-route (deliberation) is not
    /// reported as a missing CLI.
    #[test]
    fn mcp_only_component_is_not_a_missing_cli() {
        let c = comp(
            "deliberation",
            Some(true),
            json!({ "installed": true, "onPath": false, "hubRoute": true }),
        );
        let out = diagnose(json!({ "components": [c] }));
        assert_eq!(out["components"][0]["status"], json!("ok"));
        assert_ne!(out["components"][0]["status"], json!("missing"));
        assert_eq!(out["doctorExit"], json!(0));
    }

    /// A06-B: the optional aterm on an unsupported platform shows package presence
    /// and absent native support at the same time.
    #[test]
    fn unsupported_platform_keeps_package_presence() {
        let c = comp(
            "aterm",
            Some(false),
            json!({ "supported": false, "installed": true }),
        );
        let out = diagnose(json!({ "components": [c] }));
        let got = &out["components"][0];
        assert_eq!(got["status"], json!("unsupported-os"));
        assert_eq!(
            got["installed"],
            json!(true),
            "the package is still installed"
        );
        assert_eq!(got["supported"], json!(false));
        assert!(
            got["reason"].as_str().unwrap().contains("installed"),
            "the reason must state both facts, got {}",
            got["reason"]
        );
    }

    /// A06-X: two different observed versions are both shown with an explicit
    /// mismatch reason, and compatibility is never asserted.
    #[test]
    fn version_mismatch_is_reported_with_both_sources() {
        let c = comp(
            "telepty",
            Some(true),
            json!({ "version": "x", "pathVersion": "y" }),
        );
        let out = diagnose(json!({ "components": [c] }));
        let got = &out["components"][0];
        assert_eq!(
            got["versionState"],
            json!("skew"),
            "differing sources are skew, not ok"
        );
        assert_eq!(got["version"], json!("x"));
        assert_eq!(got["pathVersion"], json!("y"));
        let reason = got["versionReason"].as_str().unwrap();
        assert!(
            reason.contains('x') && reason.contains('y'),
            "both sources must appear: {reason}"
        );
        assert!(
            reason.contains("not verified"),
            "compatibility must not be asserted: {reason}"
        );
        assert_eq!(
            out["doctorExit"],
            json!(0),
            "skew is advisory, never a failure"
        );
    }

    /// A06-X: two differing sources are a fact in their own right. An unmeasured
    /// install state does not erase an observed version mismatch, and the mismatch
    /// does not turn the install state into a failure either.
    #[test]
    fn version_mismatch_is_independent_of_the_install_state() {
        for status in ["unknown", "broken", "missing"] {
            let c = comp(
                "telepty",
                Some(true),
                json!({ "status": status, "version": "x", "pathVersion": "y" }),
            );
            let out = diagnose(json!({ "components": [c] }));
            let got = &out["components"][0];
            assert_eq!(got["versionState"], json!("skew"), "{status}");
            assert_eq!(
                got["status"],
                json!(status),
                "{status} must survive unchanged"
            );
            let reason = got["versionReason"].as_str().unwrap();
            assert!(reason.contains('x') && reason.contains('y'), "{reason}");
        }
    }

    /// A06-X: equal versions are not a mismatch.
    #[test]
    fn equal_versions_are_not_skew() {
        let c = comp(
            "telepty",
            Some(true),
            json!({ "version": "0.11.4", "pathVersion": "0.11.4" }),
        );
        let out = diagnose(json!({ "components": [c] }));
        assert_eq!(out["components"][0]["versionState"], json!("ok"));
        assert_eq!(out["doctorExit"], json!(0));
    }

    /// A06-R / A06: an unmeasured install is `unknown`, never promoted to ready,
    /// and a required unmeasured install is inconclusive.
    #[test]
    fn unmeasured_install_stays_unknown() {
        let mut c = comp("brain", Some(true), json!({}));
        c.as_object_mut().unwrap().remove("installed");
        c.as_object_mut().unwrap().remove("status");
        let out = diagnose(json!({ "components": [c] }));
        let got = &out["components"][0];
        assert_eq!(got["status"], json!("unknown"));
        assert_eq!(got["installed"], json!(null), "unmeasured is not false");
        assert_eq!(out["doctorExit"], json!(7));
    }

    /// A06 / A08: an unmeasured version on an installed required component is
    /// inconclusive, not ok.
    #[test]
    fn unmeasured_version_is_inconclusive_for_required() {
        let c = comp(
            "devkit",
            Some(true),
            json!({ "version": null, "pathVersion": null }),
        );
        let out = diagnose(json!({ "components": [c] }));
        assert_eq!(out["components"][0]["versionState"], json!("unknown"));
        assert_eq!(out["doctorExit"], json!(7));
    }

    /// A06 / A08: a not-installed component has no version to judge.
    #[test]
    fn version_is_skipped_when_not_installed() {
        let c = comp(
            "logger",
            Some(false),
            json!({ "installed": false, "status": "missing" }),
        );
        let out = diagnose(json!({ "components": [c] }));
        let got = &out["components"][0];
        assert_eq!(got["versionState"], json!("skipped"));
        assert_eq!(
            got["status"],
            json!("unavailable"),
            "an optional absence is not a required miss"
        );
        assert_eq!(out["doctorExit"], json!(0));
    }

    /// Wave33bReview, `diagnose` ACCEPT_WITH_FIXES — **an absent `required` is
    /// unknown, not optional.** `required` was the one flag flattened with
    /// `unwrap_or(false)`, so `{name, installed: false}` with no `required`
    /// answered `unavailable` — "an optional component is not installed",
    /// said of a component nobody called optional. It now carries the same
    /// unmeasured state the op already uses for `installed` and `supported`.
    #[test]
    fn an_absent_required_flag_is_unknown_not_optional() {
        let c = comp(
            "logger",
            None,
            json!({ "installed": false, "status": "missing" }),
        );
        let out = diagnose(json!({ "components": [c] }));
        let got = &out["components"][0];
        assert_eq!(
            got["status"],
            json!(UNKNOWN_STATE),
            "an unmeasured requirement was answered as an optional absence"
        );
        assert_eq!(got["required"], json!(null), "{got}");
        // The reason names which fact is missing, so a caller can state it.
        assert!(
            got["reason"]
                .as_str()
                .is_some_and(|r| r.contains("required")),
            "the reason does not say what was not measured: {got}"
        );
        // An unknown requirement is not a clean doctor run — and not a failed
        // one either, which would assert a requirement nobody stated. It is
        // inconclusive (7).
        assert_eq!(out["doctorExit"], json!(EXIT_INCONCLUSIVE), "{out}");
        assert_ne!(out["doctorExit"], json!(EXIT_OK), "{out}");
        assert_ne!(out["doctorExit"], json!(EXIT_FAILED), "{out}");
    }

    /// And both stated values keep their own answers, so "nobody said" is never
    /// confused with either "optional" or "required".
    #[test]
    fn a_stated_required_flag_keeps_both_of_its_answers() {
        for (required, status, exit) in
            [(Some(false), "unavailable", 0), (Some(true), "missing", 1)]
        {
            let c = comp(
                "logger",
                required,
                json!({ "installed": false, "status": "missing" }),
            );
            let out = diagnose(json!({ "components": [c] }));
            assert_eq!(
                out["components"][0]["status"],
                json!(status),
                "{required:?}"
            );
            assert_eq!(
                out["components"][0]["required"],
                json!(required),
                "{required:?}"
            );
            assert_eq!(out["doctorExit"], json!(exit), "{required:?}");
        }
    }

    /// A06 / A08: a required absence is `missing` and fails doctor.
    #[test]
    fn required_absence_is_missing() {
        let c = comp(
            "devkit",
            Some(true),
            json!({ "installed": false, "status": "missing" }),
        );
        let out = diagnose(json!({ "components": [c] }));
        assert_eq!(out["components"][0]["status"], json!("missing"));
        assert_eq!(out["doctorExit"], json!(1));
    }

    // ── B03-B: the --timeout window, as characterized on doctor() ────────────

    /// B03-B: 1 and 60000 parse; 0 and 60001 exit 2 and nothing is checked.
    #[test]
    fn timeout_window_is_one_to_sixty_thousand() {
        let failing = comp(
            "devkit",
            Some(true),
            json!({ "status": "missing", "installed": false }),
        );
        for ok in [json!(1), json!(60000), json!(1000)] {
            let out = diagnose(json!({ "components": [failing.clone()], "timeoutMs": ok }));
            assert_eq!(
                out["doctorExit"],
                json!(1),
                "{ok} is inside the window, so checks run"
            );
        }
        for bad in [json!(0), json!(60001), json!(-1), json!(1.5)] {
            let out = diagnose(json!({ "components": [failing.clone()], "timeoutMs": bad }));
            assert_eq!(out["doctorExit"], json!(2), "{bad} must be a usage error");
            assert_eq!(
                out["components"].as_array().unwrap().len(),
                0,
                "{bad} must stop before any check runs"
            );
            assert_eq!(
                out["statusExit"],
                json!(0),
                "status does not take --timeout"
            );
        }
    }

    /// B03-B: the CLI parses the flag with /^\d+$/, so a digit string is accepted
    /// (including leading zeros) and anything else is a usage error.
    #[test]
    fn timeout_string_parsing_matches_the_cli() {
        let c = comp("telepty", Some(true), json!({}));
        for ok in ["1", "0001", "60000"] {
            let out = diagnose(json!({ "components": [c.clone()], "timeoutMs": ok }));
            assert_eq!(out["doctorExit"], json!(0), "{ok} must parse");
        }
        for bad in [
            "0", "60001", "abc", "1.5", "-1", "+1", " 5", "5 ", "", "1e3",
        ] {
            let out = diagnose(json!({ "components": [c.clone()], "timeoutMs": bad }));
            assert_eq!(out["doctorExit"], json!(2), "{bad:?} must be a usage error");
        }
    }

    /// B03: the budget is optional; omitting it is not a usage error.
    #[test]
    fn timeout_is_optional() {
        let out = diagnose(json!({ "components": [comp("telepty", Some(true), json!({}))] }));
        assert_eq!(out["doctorExit"], json!(0));
    }

    // ── A08: error contract ──────────────────────────────────────────────────

    /// A08: an unknown op is an error, not a silent empty success.
    #[test]
    fn unknown_op_is_an_error() {
        assert!(dispatch("repair", &json!({ "components": [] })).is_err());
        assert!(dispatch("", &json!({ "components": [] })).is_err());
    }

    /// A08: a malformed payload is an error, never a fabricated verdict.
    #[test]
    fn malformed_payload_is_an_error() {
        assert!(dispatch("diagnose", &json!({})).is_err());
        assert!(dispatch("diagnose", &json!({ "components": "telepty" })).is_err());
        assert!(dispatch("diagnose", &json!(null)).is_err());
        assert!(dispatch("diagnose", &json!({ "components": [1] })).is_err());
    }

    /// A08: an empty component set is a legitimate empty verdict.
    #[test]
    fn empty_component_set_is_ok() {
        let out = diagnose(json!({ "components": [] }));
        assert_eq!(out["doctorExit"], json!(0));
        assert_eq!(out["statusExit"], json!(0));
        assert_eq!(out["components"].as_array().unwrap().len(), 0);
    }

    /// Differential check against the recorded baseline table in
    /// `evidence/CH-hub-baseline.json`: every row of the characterized
    /// `doctorExitCode` behaviour that lives in the component-fact domain is
    /// replayed here with in-memory values.
    #[test]
    fn precedence_matches_the_characterized_baseline() {
        // (label, [(required, reported status, installed, supported)], expected exit)
        type Row = (
            &'static str,
            Vec<(bool, &'static str, Option<bool>, bool)>,
            u64,
        );
        let rows: Vec<Row> = vec![
            ("empty", vec![], 0),
            ("required ok only", vec![(true, "ok", Some(true), true)], 0),
            (
                "required missing",
                vec![(true, "missing", Some(false), true)],
                1,
            ),
            (
                "required broken",
                vec![(true, "broken", Some(true), true)],
                1,
            ),
            (
                "required unknown only",
                vec![(true, "unknown", Some(true), true)],
                7,
            ),
            (
                "required missing + required unknown",
                vec![
                    (true, "unknown", Some(true), true),
                    (true, "missing", Some(false), true),
                ],
                1,
            ),
            (
                "required broken + required unknown",
                vec![
                    (true, "unknown", Some(true), true),
                    (true, "broken", Some(true), true),
                ],
                1,
            ),
            (
                "optional missing only",
                vec![(false, "missing", Some(false), true)],
                0,
            ),
            (
                "optional broken only",
                vec![(false, "broken", Some(true), true)],
                0,
            ),
            (
                "optional unknown only",
                vec![(false, "unknown", Some(true), true)],
                0,
            ),
            (
                "optional unsupported-os only",
                vec![(false, "ok", Some(true), false)],
                0,
            ),
            (
                "required unsupported-os only",
                vec![(true, "ok", Some(true), false)],
                0,
            ),
            (
                "optional missing + required unknown",
                vec![
                    (false, "missing", Some(false), true),
                    (true, "unknown", Some(true), true),
                ],
                7,
            ),
        ];
        for (label, specs, expected) in rows {
            let components: Vec<Value> = specs
                .iter()
                .map(|(required, status, installed, supported)| {
                    comp(
                        "component",
                        Some(*required),
                        json!({ "status": status, "installed": installed, "supported": supported }),
                    )
                })
                .collect();
            assert_eq!(
                doctor_exit(components),
                json!(expected),
                "baseline row {label:?} must be reproduced"
            );
        }
    }

    /// A state this module does not recognize as an install fact is kept
    /// conservative: it becomes `unknown`, never `ok`. HUB's service-level states
    /// (`stopped`, `skipped`, `gate-closed`, …) belong to checks this module does
    /// not own, so a required one here is inconclusive rather than silently ready.
    #[test]
    fn unrecognized_state_is_never_promoted_to_ready() {
        for state in ["stopped", "skipped", "gate-closed", "shadowed", "", "OK"] {
            let c = comp("telepty", Some(true), json!({ "status": state }));
            let out = diagnose(json!({ "components": [c] }));
            assert_eq!(
                out["components"][0]["status"],
                json!("unknown"),
                "{state:?}"
            );
            assert_eq!(out["doctorExit"], json!(7), "{state:?}");
        }
    }

    /// The exact answer for the payload named in the task, pinned whole so that a
    /// later change to any field is visible.
    #[test]
    fn example_payload_answer_is_pinned() {
        let payload = json!({
            "components": [{
                "name": "telepty", "installed": true, "onPath": false, "supported": true,
                "hubRoute": true, "required": true, "status": "unknown",
                "version": "x", "pathVersion": "y"
            }],
            "timeoutMs": 1
        });
        let out = diagnose(payload);
        println!("{}", serde_json::to_string_pretty(&out).unwrap());
        assert_eq!(
            out,
            json!({
                "components": [{
                    "name": "telepty",
                    "required": true,
                    "installed": true,
                    "onPath": false,
                    "hubRoute": true,
                    "supported": true,
                    "status": "unknown",
                    "reason": "the component state was not measured; it is not treated as ready",
                    "version": "x",
                    "pathVersion": "y",
                    "versionState": "skew",
                    "versionReason": "the PATH copy y differs from the package copy x; \
                                      which one runs and whether they are compatible is not verified here"
                }],
                "statusExit": 0,
                "doctorExit": 7
            })
        );
    }

    /// A08: every component carries a human reason, and no reason is empty.
    #[test]
    fn every_component_has_a_reason() {
        let input = vec![
            comp("telepty", Some(true), json!({})),
            comp(
                "devkit",
                Some(true),
                json!({ "status": "missing", "installed": false }),
            ),
            comp("aterm", Some(false), json!({ "supported": false })),
            comp("brain", Some(true), json!({ "status": "unknown" })),
        ];
        let out = diagnose(json!({ "components": input }));
        for got in out["components"].as_array().unwrap() {
            assert!(
                got["reason"].as_str().is_some_and(|r| !r.is_empty()),
                "missing reason on {got}"
            );
            assert!(
                got["versionReason"].as_str().is_some_and(|r| !r.is_empty()),
                "missing versionReason on {got}"
            );
        }
    }
}
