//! Internal JSON Lines transport for the offline engine.
//!
//! One request object per line, one response object per request:
//!
//! ```text
//! {"version":1,"id":"nonempty","op":"echo","payload":…}
//!   → {"version":1,"id":…,"result":…}
//!   | {"version":1,"id":…,"error":"stable_category"}
//! ```
//!
//! This format is internal to local tests. It is not a published interface and
//! imposes nothing on the existing CLI, MCP, SDK or HTTP surfaces.
//!
//! Invariants enforced here, before any handler runs:
//!   * only contract version [`VERSION`] is accepted;
//!   * the frame must be an object with a non-empty string `id`, a string `op`
//!     and a `payload` key that is present — an omitted `payload` is a shape
//!     error and never collapses into `null`;
//!   * a line without its terminating newline is never settled as a success;
//!   * a request id settles exactly once, so a repeat never executes twice;
//!   * error frames carry a stable category only, never the original payload.

use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::{BufRead, Write};

/// The only contract version this engine speaks.
pub const VERSION: u64 = 1;

/// Stable error categories. Nothing derived from the request text appears here.
mod category {
    pub const INVALID_JSON: &str = "invalid_json";
    pub const INVALID_REQUEST: &str = "invalid_request";
    pub const INCOMPLETE_FINAL_LINE: &str = "incomplete_final_line";
    pub const INVALID_ENCODING: &str = "invalid_encoding";
    pub const UNSUPPORTED_VERSION: &str = "unsupported_version";
    pub const DUPLICATE_ID: &str = "duplicate_id";
}

/// A frame that passed shape and version checks.
struct Request<'a> {
    id: &'a str,
    op: &'a str,
    payload: &'a Value,
}

/// Why a line cannot become a [`Request`]. `id` is carried when it was readable
/// and trustworthy, so the caller can still settle the right request.
struct Rejected<'a> {
    id: Option<&'a str>,
    category: &'static str,
}

/// Read JSON Lines requests from `reader`, settle each one on `writer` exactly
/// once, and run `dispatch` only for frames that satisfy the contract.
///
/// `dispatch` receives the op and the payload as written, and returns either a
/// result value or a stable error category. It is never called for an unknown
/// version, a malformed frame, an unterminated final line, or a repeated id.
pub fn serve<R: BufRead, W: Write>(
    mut reader: R,
    mut writer: W,
    mut dispatch: impl FnMut(&str, &Value) -> Result<Value, &'static str>,
) -> std::io::Result<()> {
    let mut settled: HashSet<String> = HashSet::new();
    let mut raw: Vec<u8> = Vec::new();

    loop {
        raw.clear();
        let read = reader.read_until(b'\n', &mut raw)?;
        if read == 0 {
            break;
        }
        // A final line that the writer never terminated is not a whole frame.
        if raw.last() != Some(&b'\n') {
            write_frame(&mut writer, None, Err(category::INCOMPLETE_FINAL_LINE))?;
            break;
        }
        let line = match std::str::from_utf8(&raw) {
            Ok(s) => s.trim(),
            Err(_) => {
                write_frame(&mut writer, None, Err(category::INVALID_ENCODING))?;
                continue;
            }
        };
        if line.is_empty() {
            continue;
        }

        let parsed: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            // The parser message quotes the input, so only the category escapes.
            Err(_) => {
                write_frame(&mut writer, None, Err(category::INVALID_JSON))?;
                continue;
            }
        };

        let outcome = match parse_request(&parsed) {
            Err(Rejected { id, category }) => {
                write_frame(&mut writer, id, Err(category))?;
                continue;
            }
            Ok(req) => {
                if !settled.insert(req.id.to_string()) {
                    write_frame(&mut writer, Some(req.id), Err(category::DUPLICATE_ID))?;
                    continue;
                }
                (req.id, dispatch(req.op, req.payload))
            }
        };
        let (id, result) = outcome;
        let outcome = match &result {
            Ok(value) => Ok(value),
            Err(category) => Err(*category),
        };
        write_frame(&mut writer, Some(id), outcome)?;
    }

    writer.flush()
}

/// Validate one parsed line against the frame contract.
fn parse_request(v: &Value) -> Result<Request<'_>, Rejected<'_>> {
    let obj = v.as_object().ok_or(Rejected {
        id: None,
        category: category::INVALID_REQUEST,
    })?;

    // The id is read first so a rejected frame can still name its request, but
    // only once it is a usable id: anything else settles without one.
    let id = match obj.get("id").and_then(Value::as_str) {
        Some(s) if !s.is_empty() => s,
        _ => {
            return Err(Rejected {
                id: None,
                category: category::INVALID_REQUEST,
            })
        }
    };
    let reject = |category| Rejected {
        id: Some(id),
        category,
    };

    match obj.get("version").and_then(Value::as_u64) {
        Some(VERSION) => {}
        Some(_) => return Err(reject(category::UNSUPPORTED_VERSION)),
        // A missing or non-numeric version is a shape error, not a known other
        // version: it is not re-read as the newest one.
        None => return Err(reject(category::INVALID_REQUEST)),
    }

    let op = obj
        .get("op")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| reject(category::INVALID_REQUEST))?;

    // Present-and-null is a value; omitted is a shape error. The two never merge.
    let payload = obj
        .get("payload")
        .ok_or_else(|| reject(category::INVALID_REQUEST))?;

    Ok(Request { id, op, payload })
}

/// Write the single settlement frame for one request.
fn write_frame<W: Write>(
    writer: &mut W,
    id: Option<&str>,
    outcome: Result<&Value, &'static str>,
) -> std::io::Result<()> {
    let id = match id {
        Some(s) => Value::String(s.to_string()),
        None => Value::Null,
    };
    let frame = match outcome {
        Ok(result) => json!({"version": VERSION, "id": id, "result": result}),
        Err(category) => json!({"version": VERSION, "id": id, "error": category}),
    };
    writeln!(writer, "{frame}")?;
    // A settled request is settled on the wire too. Without this the frame can
    // sit in a buffered writer until EOF, so an interactive peer that waits for
    // the reply before sending its next line never sees one.
    writer.flush()
}
