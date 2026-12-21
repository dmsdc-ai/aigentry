//! A04 — the JSON boundary of [`crate::roots`].
//!
//! The kernel resolves; this module only reads a payload and renders the
//! answer, in the convention [`crate::precheck`] and [`crate::gates`] use: one
//! `dispatch(op, payload)`, ops it does not own refused without running
//! anything, and an error vocabulary of its own namespaced with the op name.
//!
//! Four rules, and the first is the whole point of A04:
//!
//! * **Nothing is read from the process.** No environment, no `HOME`, no cwd,
//!   no `PATH`, no real filesystem. The root, the binary and the port are
//!   caller-supplied, and so is every *observation* of them: the module builds
//!   a [`crate::roots::FsProbe`] out of the stated observations alone
//!   ([`StatedFs`]) rather than handing the kernel [`crate::roots::StdFs`].
//!   Two callers with different observations therefore get different answers
//!   on the same machine, and the same caller gets the same answer on any
//!   machine.
//! * **A missing fact is not an observation.** A path nobody stated anything
//!   about is not "absent" and not "there": the probe reports it as unreadable
//!   and the kernel refuses. Nothing here invents "exists and is a directory".
//! * **A malformed fact is a named refusal.** A non-absolute path, a
//!   provenance that is not one of the stated words, a port that is not an
//!   integer, an observation row without its type: each is its own error, and
//!   nothing is judged from the payload.
//! * **No caller string is echoed.** Not even a redacted one: the answer
//!   carries provenances, the port and whether the root's identity was strong,
//!   and never a path or a path component.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

use crate::roots::{resolve, FsProbe, Provenance, Request, ResolveError, Sourced, Stat};

/// The single entry point. Only `"root-resolve"` is owned here.
///
/// # Errors
/// Returns this module's own error names: an unsupported op, a payload that is
/// not an object, or a fact that was stated malformed.
pub fn dispatch(op: &str, payload: &Value) -> Result<Value, &'static str> {
    match op {
        "root-resolve" => root_resolve(payload),
        _ => Err("root-resolve/unsupported-op"),
    }
}

fn root_resolve(payload: &Value) -> Result<Value, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("root-resolve/payload-must-be-object")?;
    let fs = StatedFs::read(obj.get("observations"))?;
    let request = read_request(obj)?;
    Ok(render(&resolve(&request, &fs)))
}

// ------------------------------------------------------------------ reading

/// The filesystem as the caller stated it, and nothing else.
///
/// Every answer comes from the payload: a path with a stated row answers with
/// that row, and a path with none is **unreadable**, not absent. The
/// difference matters — [`crate::roots`] turns "does not exist" and "not
/// readable" into different refusals, and neither is a pass.
struct StatedFs {
    rows: BTreeMap<PathBuf, Observed>,
}

struct Observed {
    stat: Stat,
    canonical: PathBuf,
}

impl FsProbe for StatedFs {
    fn stat(&self, path: &Path) -> io::Result<Option<Stat>> {
        match self.rows.get(path) {
            Some(row) => Ok(Some(row.stat)),
            None => Err(io::Error::other(
                "nobody stated an observation of this path",
            )),
        }
    }

    fn canonicalize(&self, path: &Path) -> io::Result<PathBuf> {
        match self.rows.get(path) {
            Some(row) => Ok(row.canonical.clone()),
            None => Err(io::Error::other(
                "nobody stated an observation of this path",
            )),
        }
    }
}

impl StatedFs {
    /// Reads the stated observations. Absent is an empty set — nobody looked
    /// at anything — which refuses every path rather than passing any.
    fn read(value: Option<&Value>) -> Result<Self, &'static str> {
        let mut rows = BTreeMap::new();
        let items = match value {
            None | Some(Value::Null) => return Ok(StatedFs { rows }),
            Some(Value::Array(items)) => items,
            Some(_) => return Err("root-resolve/invalid-observations"),
        };
        for item in items {
            let row = item
                .as_object()
                .ok_or("root-resolve/invalid-observation-row")?;
            let at = path(row.get("path"), "root-resolve/invalid-observation-path")?;
            // A type nobody stated is not a type: the row is malformed rather
            // than quietly "neither a directory nor a file".
            let stat = Stat {
                is_dir: flag(row.get("is_dir"), "root-resolve/invalid-observation")?,
                is_file: flag(row.get("is_file"), "root-resolve/invalid-observation")?,
                dev: id(row.get("dev"))?,
                ino: id(row.get("ino"))?,
            };
            let canonical = match row.get("canonical") {
                // Unstated means "it resolves to itself", which the kernel
                // then compares; it is not a licence to follow a link.
                None | Some(Value::Null) => at.clone(),
                Some(value) => path(Some(value), "root-resolve/invalid-canonical")?,
            };
            if rows.insert(at, Observed { stat, canonical }).is_some() {
                // Two rows for one path is two answers to one question. The
                // module picks neither.
                return Err("root-resolve/duplicate-observation");
            }
        }
        Ok(StatedFs { rows })
    }
}

/// A required non-blank path, taken as the caller spelled it. The kernel
/// judges absoluteness and canonicality; nothing is normalised here.
fn path(value: Option<&Value>, error: &'static str) -> Result<PathBuf, &'static str> {
    let text = value.and_then(Value::as_str).ok_or(error)?;
    if text.trim().is_empty() {
        return Err(error);
    }
    Ok(PathBuf::from(text))
}

/// A required boolean. `"true"` is not `true` and `1` is not `true`.
fn flag(value: Option<&Value>, error: &'static str) -> Result<bool, &'static str> {
    match value {
        Some(Value::Bool(flag)) => Ok(*flag),
        Some(_) | None => Err(error),
    }
}

/// A device or inode number. Absent or `null` is "this platform does not
/// report it", which the kernel already knows how to treat: the identity is
/// not strong and a same-path replacement is not detectable.
fn id(value: Option<&Value>) -> Result<Option<u64>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => number
            .as_u64()
            .map(Some)
            .ok_or("root-resolve/invalid-identity"),
        Some(_) => Err("root-resolve/invalid-identity"),
    }
}

/// Where a caller-supplied value came from, by name. Required beside the
/// value: a value with no stated origin is malformed, because provenance is
/// part of what A04 answers and there is no "unknown" for it.
fn provenance(value: Option<&Value>) -> Result<Provenance, &'static str> {
    match value.and_then(Value::as_str) {
        Some("flag") => Ok(Provenance::Flag),
        Some("env") => Ok(Provenance::Env),
        Some(_) | None => Err("root-resolve/invalid-provenance"),
    }
}

/// One optional caller-supplied path with its provenance. Absent is absent —
/// the kernel has its own answer for an unconfigured root and for a binary
/// that was not given, and neither is filled in from anywhere.
fn sourced_path(
    value: Option<&Value>,
    path_error: &'static str,
    object_error: &'static str,
) -> Result<Option<Sourced<PathBuf>>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(row)) => Ok(Some(Sourced {
            value: path(row.get("path"), path_error)?,
            provenance: provenance(row.get("provenance"))?,
        })),
        Some(_) => Err(object_error),
    }
}

fn read_request(obj: &Map<String, Value>) -> Result<Request, &'static str> {
    let mut request = Request::empty();
    if let Some(root) = sourced_path(
        obj.get("root"),
        "root-resolve/invalid-root-path",
        "root-resolve/invalid-root",
    )? {
        request = request.with_root(root);
    }
    if let Some(binary) = sourced_path(
        obj.get("binary"),
        "root-resolve/invalid-binary-path",
        "root-resolve/invalid-binary",
    )? {
        request = request.with_binary(binary);
    }
    if let Some(port) = obj.get("port") {
        match port {
            Value::Null => {}
            Value::Object(row) => {
                // Widened to i64 on purpose: an out-of-range port is the
                // kernel's `port_invalid`, never a wrap and never a default.
                let value = row
                    .get("value")
                    .and_then(Value::as_i64)
                    .ok_or("root-resolve/invalid-port")?;
                request = request.with_port(Sourced {
                    value,
                    provenance: provenance(row.get("provenance"))?,
                });
            }
            _ => return Err("root-resolve/invalid-port"),
        }
    }
    if flag_or_false(obj.get("cancelled"))? {
        request.cancel.cancel();
    }
    Ok(request)
}

/// The cancel flag. Absent is "not cancelled", which is a statement the
/// caller makes by omission and the only default in this module; anything
/// other than a boolean is malformed.
fn flag_or_false(value: Option<&Value>) -> Result<bool, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(flag)) => Ok(*flag),
        Some(_) => Err("root-resolve/invalid-cancelled"),
    }
}

// ----------------------------------------------------------------- rendering

/// The refusal, under the kernel's own variant names. The `name` each variant
/// carries is the caller's path, redacted to its last component — still a
/// caller string, so it is **not** rendered. The `reason` is the kernel's own
/// static text and is.
fn error_json(error: &ResolveError) -> Value {
    let (name, reason): (&str, Option<&'static str>) = match error {
        ResolveError::RootUnconfigured => ("root_unconfigured", None),
        ResolveError::RootNotAbsolute { .. } => ("root_not_absolute", None),
        ResolveError::RootNotCanonical { .. } => ("root_not_canonical", None),
        ResolveError::RootUnusable { reason, .. } => ("root_unusable", Some(reason)),
        ResolveError::RootChanged { .. } => ("root_changed", None),
        ResolveError::BinaryUnusable { reason, .. } => ("binary_unusable", Some(reason)),
        ResolveError::PortInvalid { .. } => ("port_invalid", None),
        ResolveError::Cancelled => ("cancelled", None),
    };
    let mut out = Map::new();
    out.insert("section".to_string(), json!("A04"));
    out.insert("resolved".to_string(), json!(false));
    out.insert("error".to_string(), json!(name));
    if let Some(reason) = reason {
        out.insert("reason".to_string(), json!(reason));
    }
    Value::Object(out)
}

/// The answer. `resolved` is a value, never an absence of errors, and no path
/// crosses the wire in either direction of the answer.
fn render(outcome: &Result<crate::roots::Plan, ResolveError>) -> Value {
    match outcome {
        Err(error) => error_json(error),
        Ok(plan) => json!({
            "section": "A04",
            "resolved": true,
            "root_provenance": plan.root.provenance.as_str(),
            "binary_provenance": plan.binary.provenance.as_str(),
            "port": plan.port.value,
            "port_provenance": plan.port.provenance.as_str(),
            // Whether a same-path replacement would be detectable at all.
            "root_identity_strong": plan.root_identity.is_strong(),
        }),
    }
}
