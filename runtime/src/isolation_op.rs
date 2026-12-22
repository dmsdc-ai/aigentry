//! H07 — the JSON boundary of [`crate::isolation`].
//!
//! Same convention as [`crate::precheck`]: one `dispatch(op, payload)`, ops it
//! does not own refused without running anything, its own namespaced errors.
//!
//! **Read-only by construction.** This op calls [`isolation::decide`], never
//! `admit`: `admit` is the module's only writer and records a claim in a
//! ledger, which a JSON request cannot own — the ledger would have to live
//! somewhere across calls, and a boundary that invented one per request would
//! record claims nobody keeps. So this answers "would this attempt be
//! adopted", and the caller that holds the ledger calls `admit` itself.
//!
//! Strict reading. Every unobserved fact stays unobserved: an absent exposure
//! category is `unknown` (not clear), absent services are `not_observed` (not
//! "none running"), absent foreign children are `not_observed` (not "none"),
//! and a resource with no separation stated is simply not stated — the kernel
//! answers `separation_unproven` for it. A malformed fact is a named refusal,
//! nothing is coerced, and no caller label is echoed: the answer names
//! resources, categories and ports, never the test id, the service names or
//! the child labels.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Map, Value};

use crate::isolation::{
    decide, Attempt, Children, Decision, Exposure, ExposureState, LabelField, Observed, Platform,
    PortPlan, Reason, Reselection, Resource, Separation, ServiceObservation, Surface,
};

/// The single entry point. Only `"isolation"` is owned here.
///
/// # Errors
/// An unsupported op, a payload that is not an object, or a malformed fact.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "isolation" => isolation(payload),
        _ => Err("isolation/unsupported-op"),
    }
}

fn isolation(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("isolation/payload-must-be-object")?;
    let attempt = read_attempt(obj)?;
    Ok(render(&decide(&attempt)))
}

// ------------------------------------------------------------------ reading

fn text(value: Option<&Value>, error: &'static str) -> Result<String, &'static str> {
    Ok(value.and_then(Value::as_str).ok_or(error)?.to_string())
}

fn separation(value: &Value) -> Result<Separation, &'static str> {
    match value.as_str() {
        Some("disposable_os") => Ok(Separation::DisposableOs),
        Some("os_sandbox") => Ok(Separation::OsSandbox),
        Some("environment_redirect") => Ok(Separation::EnvironmentRedirect),
        Some("unproven") => Ok(Separation::Unproven),
        _ => Err("isolation/invalid-separation"),
    }
}

fn resource(name: &str) -> Result<Resource, &'static str> {
    match name {
        "home" => Ok(Resource::Home),
        "prefix" => Ok(Resource::Prefix),
        "cache" => Ok(Resource::Cache),
        "binary" => Ok(Resource::Binary),
        "ports" => Ok(Resource::Ports),
        _ => Err("isolation/invalid-resource"),
    }
}

/// An exposure category. Absent is `unknown` — never `clear`: only a check
/// that was made can say a category is clear.
fn exposure_state(value: Option<&Value>) -> Result<ExposureState, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(ExposureState::Unknown),
        Some(Value::String(word)) => match word.as_str() {
            "unknown" => Ok(ExposureState::Unknown),
            "clear" => Ok(ExposureState::Clear),
            "present" => Ok(ExposureState::Present),
            _ => Err("isolation/invalid-exposure"),
        },
        Some(_) => Err("isolation/invalid-exposure"),
    }
}

fn exposure(value: Option<&Value>) -> Result<Exposure, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Exposure::default()),
        Some(Value::Object(obj)) => Ok(Exposure {
            real_mounts: exposure_state(obj.get("real_mounts"))?,
            credentials: exposure_state(obj.get("credentials"))?,
            auto_login: exposure_state(obj.get("auto_login"))?,
            publish_path: exposure_state(obj.get("publish_path"))?,
        }),
        Some(_) => Err("isolation/invalid-exposure"),
    }
}

fn port(value: &Value) -> Result<u16, &'static str> {
    value
        .as_u64()
        .and_then(|p| u16::try_from(p).ok())
        .ok_or("isolation/invalid-port")
}

fn ports(value: Option<&Value>) -> Result<Vec<u16>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items.iter().map(port).collect(),
        Some(_) => Err("isolation/invalid-port"),
    }
}

fn port_plan(value: Option<&Value>) -> Result<PortPlan, &'static str> {
    let obj = value
        .and_then(Value::as_object)
        .ok_or("isolation/invalid-ports")?;
    let permitted = obj
        .get("permitted")
        .and_then(Value::as_array)
        .ok_or("isolation/invalid-permitted-range")?;
    if permitted.len() != 2 {
        return Err("isolation/invalid-permitted-range");
    }
    Ok(PortPlan {
        requested: ports(obj.get("requested"))?,
        occupied: ports(obj.get("occupied"))?,
        permitted: (port(&permitted[0])?, port(&permitted[1])?),
        separation: separation(
            obj.get("separation")
                .ok_or("isolation/invalid-separation")?,
        )?,
    })
}

/// Services observed before and after. Absent is **not observed** — not "none
/// were running", which is a claim only a check can make.
fn services(value: Option<&Value>) -> Result<Observed<ServiceObservation>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Observed::NotObserved),
        Some(Value::String(word)) if word == "not_observed" => Ok(Observed::NotObserved),
        Some(Value::Array(rows)) => {
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let row = row.as_object().ok_or("isolation/invalid-service-row")?;
                let pid = |key: &str| -> Result<Option<u32>, &'static str> {
                    match row.get(key) {
                        None | Some(Value::Null) => Ok(None),
                        Some(value) => Ok(Some(
                            value
                                .as_u64()
                                .and_then(|p| u32::try_from(p).ok())
                                .ok_or("isolation/invalid-pid")?,
                        )),
                    }
                };
                out.push(ServiceObservation {
                    service: text(row.get("service"), "isolation/invalid-service-row")?,
                    pid_before: pid("pid_before")?,
                    pid_after: pid("pid_after")?,
                    state_before: match row.get("state_before") {
                        None | Some(Value::Null) => String::new(),
                        Some(value) => text(Some(value), "isolation/invalid-service-row")?,
                    },
                    state_after: match row.get("state_after") {
                        None | Some(Value::Null) => String::new(),
                        Some(value) => text(Some(value), "isolation/invalid-service-row")?,
                    },
                });
            }
            Ok(Observed::Seen(out))
        }
        Some(_) => Err("isolation/invalid-services"),
    }
}

fn label_list(value: Option<&Value>, error: &'static str) -> Result<Vec<String>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| Ok(item.as_str().ok_or(error)?.to_string()))
            .collect(),
        Some(_) => Err(error),
    }
}

fn children(value: Option<&Value>) -> Result<Children, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(Children::default()),
        Some(Value::Object(obj)) => Ok(Children {
            owned: label_list(obj.get("owned"), "isolation/invalid-children")?,
            // Absent is not observed; `[]` is "looked, none there".
            foreign: match obj.get("foreign") {
                None | Some(Value::Null) => Observed::NotObserved,
                Some(Value::String(word)) if word == "not_observed" => Observed::NotObserved,
                Some(value @ Value::Array(_)) => {
                    Observed::Seen(label_list(Some(value), "isolation/invalid-children")?)
                }
                Some(_) => return Err("isolation/invalid-children"),
            },
        }),
        Some(_) => Err("isolation/invalid-children"),
    }
}

pub(crate) fn read_attempt(obj: &Map<String, Value>) -> Result<Attempt, &'static str> {
    let separations = match obj.get("separation") {
        None | Some(Value::Null) => BTreeMap::new(),
        Some(Value::Object(rows)) => {
            let mut out = BTreeMap::new();
            for (name, value) in rows {
                out.insert(resource(name)?, separation(value)?);
            }
            out
        }
        Some(_) => return Err("isolation/invalid-separation"),
    };
    let platform = match obj.get("platform") {
        // Unstated, which the kernel answers as `platform_unstated`.
        None | Some(Value::Null) => Platform {
            os: String::new(),
            cpu: String::new(),
        },
        Some(Value::Object(row)) => Platform {
            os: text(row.get("os"), "isolation/invalid-platform")?,
            cpu: text(row.get("cpu"), "isolation/invalid-platform")?,
        },
        Some(_) => return Err("isolation/invalid-platform"),
    };
    Ok(Attempt {
        test_id: text(obj.get("test_id"), "isolation/invalid-test-id")?,
        platform,
        surface: match obj.get("surface").and_then(Value::as_str) {
            Some("cli") => Surface::Cli,
            Some("gui") => Surface::Gui,
            _ => return Err("isolation/invalid-surface"),
        },
        separation: separations,
        ports: port_plan(obj.get("ports"))?,
        exposure: exposure(obj.get("exposure"))?,
        services: services(obj.get("services"))?,
        claims: label_list(obj.get("claims"), "isolation/invalid-claims")?
            .into_iter()
            .collect::<BTreeSet<String>>(),
        children: children(obj.get("children"))?,
    })
}

// ----------------------------------------------------------------- rendering

fn resource_name(resource: Resource) -> &'static str {
    match resource {
        Resource::Home => "home",
        Resource::Prefix => "prefix",
        Resource::Cache => "cache",
        Resource::Binary => "binary",
        Resource::Ports => "ports",
    }
}

fn label_field_name(field: LabelField) -> &'static str {
    match field {
        LabelField::TestId => "test_id",
        LabelField::ServiceName => "service_name",
        LabelField::OwnedChild => "owned_child",
        LabelField::ForeignChild => "foreign_child",
        LabelField::Claim => "claim",
    }
}

/// One reason, as a name plus the value it is about. Resources, categories and
/// ports are the kernel's own vocabulary; no caller label is rendered.
fn reason_json(reason: &Reason) -> Value {
    match reason {
        Reason::EnvironmentRedirectionOnly(resource) => json!({
            "reason": "environment_redirection_only", "resource": resource_name(*resource)}),
        Reason::SeparationUnproven(resource) => json!({
            "reason": "separation_unproven", "resource": resource_name(*resource)}),
        Reason::GuiRequiresOsSeparation => json!({"reason": "gui_requires_os_separation"}),
        Reason::RealMountExposure => json!({"reason": "real_mount_exposure"}),
        Reason::CredentialExposure => json!({"reason": "credential_exposure"}),
        Reason::AutoLoginExposure => json!({"reason": "auto_login_exposure"}),
        Reason::PublishPathExposure => json!({"reason": "publish_path_exposure"}),
        Reason::RealMountExposureUnknown => json!({"reason": "real_mount_exposure_unknown"}),
        Reason::CredentialExposureUnknown => json!({"reason": "credential_exposure_unknown"}),
        Reason::AutoLoginExposureUnknown => json!({"reason": "auto_login_exposure_unknown"}),
        Reason::PublishPathExposureUnknown => json!({"reason": "publish_path_exposure_unknown"}),
        Reason::PreExistingServicesNotObserved => {
            json!({"reason": "pre_existing_services_not_observed"})
        }
        Reason::PreExistingServiceEvidenceIncomplete => {
            json!({"reason": "pre_existing_service_evidence_incomplete"})
        }
        Reason::ForeignChildrenNotObserved => json!({"reason": "foreign_children_not_observed"}),
        Reason::SharingUndecided => json!({"reason": "sharing_undecided"}),
        Reason::LabelNotPermitted(field) => json!({
            "reason": "label_not_permitted", "field": label_field_name(*field)}),
        Reason::PortOccupied(port) => json!({"reason": "port_occupied", "port": port}),
        Reason::PortOutsidePermittedRange(port) => json!({
            "reason": "port_outside_permitted_range", "port": port}),
        Reason::PreExistingServiceDisturbed => json!({"reason": "pre_existing_service_disturbed"}),
        Reason::ForeignChildPresent => json!({"reason": "foreign_child_present"}),
        Reason::ResourceAlreadyAssigned => json!({"reason": "resource_already_assigned"}),
        // The claims, by the names the table holds. No holder: naming one
        // tells a harness about another's run.
        Reason::ClaimsTakenByAnother(claims) => json!({
            "reason": "claims_taken_by_another", "claims": claims}),
        // The fault is named: the operator reading this has a different
        // errand for each of them. `contents` answers the question they act
        // on before the errand — whether anything is known about the table's
        // contents at all — so a read that was refused is never read as a
        // table that needs recovering.
        Reason::ClaimTableFault(fault) => json!({
            "reason": "claim_table_fault",
            "fault": fault.name(),
            "contents": fault.contents().name(),
        }),
        Reason::PlatformUnstated => json!({"reason": "platform_unstated"}),
    }
}

fn reselection_json(reselection: &Reselection) -> Value {
    json!({
        "permitted": [reselection.permitted.0, reselection.permitted.1],
        "excluding": reselection.excluding,
        "stop_existing_service": reselection.stop_existing_service,
    })
}

/// The answer, under the kernel's own names. `adopt` is a value of the
/// decision, and this op records nothing: see the module doc.
pub(crate) fn render(decision: &Decision) -> Value {
    let mut out = Map::new();
    out.insert("section".to_string(), json!("H07"));
    out.insert("adopt".to_string(), json!(decision.is_adopt()));
    out.insert("recorded".to_string(), json!(false));
    match decision {
        Decision::Adopt => {
            out.insert("decision".to_string(), json!("adopt"));
        }
        Decision::Hold {
            reasons: _,
            reselect_ports,
        } => {
            out.insert("decision".to_string(), json!("hold"));
            out.insert(
                "reselect_ports".to_string(),
                reselect_ports
                    .as_ref()
                    .map_or(Value::Null, reselection_json),
            );
        }
        Decision::Refused { .. } => {
            out.insert("decision".to_string(), json!("refused"));
        }
    }
    out.insert(
        "reasons".to_string(),
        Value::Array(decision.reasons().iter().map(reason_json).collect()),
    );
    Value::Object(out)
}
