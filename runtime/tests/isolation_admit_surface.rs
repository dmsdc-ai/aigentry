//! The admission op is compiled, and it is still not reachable from the
//! generic route.
//!
//! The module was held out of the build while the ledger it is written
//! against was missing: a declaration whose module does not compile fails the
//! whole crate, so the line was commented with the reason beside it. The
//! ledger it names is in the tree now, so the line is back — and that is the
//! whole of the change. Admission *writes*, and a name that writes never
//! joins the generic route's allow-list, whatever its review says.

use std::fs;
use std::path::Path;

fn read(rel: &str) -> String {
    let p = Path::new(env!("CARGO_MANIFEST_DIR")).join(rel);
    fs::read_to_string(&p).unwrap_or_else(|e| panic!("{}: {e}", p.display()))
}

/// The declaration is real code, not a commented-out line with a reason.
#[test]
fn the_admission_module_is_declared_and_therefore_compiled() {
    let declared = read("src/lib.rs")
        .lines()
        .map(str::trim)
        .any(|l| l == "pub mod isolation_admit_op;");
    assert!(
        declared,
        "`pub mod isolation_admit_op;` must be a live declaration: a module \
         that is not declared is not compiled, and its cases prove nothing"
    );
}

/// Written as an allow-list test, so a *new* admission name fails too.
#[test]
fn admission_is_not_on_the_generic_route_under_any_name() {
    let adapter = read("adapter/cli.mjs");
    let (_, rest) = adapter
        .split_once("export const ALLOWED_OPS")
        .expect("the adapter still declares an allow-list");
    let block = rest
        .split_once("])")
        .expect("the allow-list still closes")
        .0;
    for name in ["isolation-admit", "isolation_admit", "admit"] {
        assert!(
            !block.contains(&format!("'{name}'")),
            "{name:?} writes to a claim table and must not be on the \
             generic route"
        );
        assert_eq!(
            aigentry_runtime::route(name, &serde_json::json!({})).err(),
            Some("unknown_op"),
            "{name:?} has no engine arm either: the op needs a table the \
             route does not own"
        );
    }
}
