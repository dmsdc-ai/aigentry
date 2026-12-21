//! Shared fixtures for the `session-plan` tests. Nothing here starts a
//! process, opens a socket or touches a live session.

#![allow(dead_code)]

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{json, Value};

/// A fresh, private journal root per case: `0700`, under the test binary's own
/// directory, so nothing is shared between cases and no temp dir is assumed.
/// The same shape `tests/host_attempt.rs:60` uses.
pub fn journal_root(label: &str) -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let mut dir = std::env::current_exe().expect("test binary path");
    dir.pop();
    dir.pop();
    dir.push("session-plan-journal-roots");
    dir.push(format!("{}-{label}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("journal root");
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).expect("0700");
    std::fs::canonicalize(&dir).expect("canonical")
}

/// A complete, well-formed phase-1 request. Every value is a dummy.
pub fn plan_request(root: &std::path::Path, task: &str, attempt: &str) -> Value {
    json!({
        "identity": {
            "task": task,
            "role": "coder",
            "sid": "sid-1",
            "attempt": attempt,
            "provider": "synthetic-provider",
            "host": "provider.invalid",
            "machine": "m-1",
            "session_id": "sess-1",
            "generation": 7,
            "command": "/bin/sh",
            "args": ["-c", "true"],
            "cwd": "/work/attempt-a-1",
            "plan": 4,
            "revision": 2,
            "change": "ch-1"
        },
        // A decision somebody recorded. Not a boolean saying "allowed": the op
        // builds a ledger row from it and the engine's own `read_for` is what
        // turns that into a decision.
        "approvals": { "create": { "approver": "operator" } },
        // Observations, judged by the engine, not by the caller.
        "observations": {
            "confined": ["process_tool", "filesystem_read", "filesystem_write", "report"],
            "verifier": "test-probe",
            "lifetime_ms": 60000,
            // What the embedder says the daemon answered. `null` here means
            // nothing was observed, and the op then refuses to proceed.
            "daemon": { "cli_version": "0.11.4", "observed_version": "0.11.4" }
        },
        "journal_root": root.to_str().expect("utf-8")
    })
}
