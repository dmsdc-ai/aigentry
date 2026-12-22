//! The JSON boundary that **admits** an attempt into a claim table.
//!
//! [`crate::isolation_op`] is read-only by construction: it answers "would this
//! attempt be adopted" and leaves the recording to whoever holds the ledger.
//! This module is the other half — the op that *owns* a
//! [`ClaimTable`](crate::isolation::ClaimTable) and calls
//! [`admit_in`](crate::isolation::admit_in), so the judgement and the recording
//! happen in one window and two attempts cannot both be adopted for one
//! service.
//!
//! **The op's name, `isolation-admit`, is provisional** and is not on the
//! generic route: this op writes, and only a reviewed read-only op joins
//! `ALLOWED_OPS` (owners.md). The engine entry owner's request lines are in
//! the engine entry owner's request file.
//!
//! Written against the trait only. Nothing here names an implementor: the
//! cases run `MemoryClaimTable`, and the durable table being built in
//! `runtime/src/claim_store.rs` drops in with no change to this file.
//!
//! Two things do not cross this boundary:
//!
//! - **The grant.** An adoption mints a [`Holding`], the unforgeable key that
//!   releases the claims. It is returned to the caller in [`Answer::holding`],
//!   never rendered into JSON: a grant on the wire is a grant anyone can
//!   replay, and the holder of the claims is the process that admitted them.
//! - **Caller labels.** As in [`crate::isolation_op`], the answer names
//!   resources, categories and ports — never the test id, the service names or
//!   the child labels.
//!
//! The attempt is read by [`crate::isolation_op`]'s own reader, so a malformed
//! fact keeps that module's error name (`isolation/invalid-surface` and so on):
//! it is the same fact vocabulary, read once, and a second spelling of the same
//! refusal would be a second thing to keep in step. The errors this op owns are
//! its own (`isolation-admit/...`).

use serde_json::{json, Value};

use crate::isolation::{admit_in, ClaimTable, Holding};
use crate::isolation_op::{read_attempt, render};

/// What an admission answers: the JSON for the caller, and — when the attempt
/// was adopted — the grant that releases its claims.
#[derive(Debug)]
#[must_use]
pub struct Answer {
    /// The rendered decision. Safe to log and to put on the wire.
    pub json: Value,
    /// The grant, when the attempt was adopted. The caller keeps it for as
    /// long as it holds the claims; dropping it without
    /// [`release`](crate::isolation::ClaimTable::release) leaves them held.
    pub holding: Option<Holding>,
}

/// The single entry point. Only `"isolation-admit"` is owned here.
///
/// # Errors
/// An unsupported op, a payload that is not an object, or a malformed fact.
pub fn dispatch(
    op: &str,
    payload: &Value,
    table: &mut dyn ClaimTable,
) -> Result<Answer, &'static str> {
    match op {
        "isolation-admit" => admit(payload, table),
        _ => Err("isolation-admit/unknown-op"),
    }
}

fn admit(payload: &Value, table: &mut dyn ClaimTable) -> Result<Answer, &'static str> {
    let obj = payload
        .as_object()
        .ok_or("isolation-admit/payload-must-be-object")?;
    let attempt = read_attempt(obj)?;

    let admitted = admit_in(&attempt, table);
    let mut json = render(admitted.decision());
    let holding = admitted.into_holding();
    // `render` reports `recorded: false` because its own op never writes. Here
    // it is the table's answer, not a hope: recorded exactly when the table
    // minted a grant.
    json["recorded"] = json!(holding.is_some());
    Ok(Answer { json, holding })
}
