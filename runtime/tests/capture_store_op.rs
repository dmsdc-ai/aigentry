//! U1 — the JSON boundary of the capture-store declaration kernel (E2E02 step
//! 4). Every root, version and count below is a dummy. Nothing is walked,
//! resolved, imported, created or initialised: the caller states every fact in
//! `observed`, and these cases only check how the stated facts are judged.

use aigentry_runtime::capture_store_op::dispatch;
use serde_json::{json, Value};

/// The op's provisional name, in one place — a public name is the user's
/// decision before any release.
const OP: &str = "capture-inventory";

/// A dummy absolute path, in the shape the platform this runs on calls
/// absolute. The engine applies its target's own rule to the caller's text
/// and touches no filesystem (`src/capture_store.rs:175`), so a fixture that
/// is absolute on unix only is refused on Windows as
/// `capture_inventory/root_not_absolute` — before any fact the case is about
/// has been read. A leading separator is not absolute on Windows: a path
/// there needs a drive.
fn abs(tail: &str) -> String {
    if cfg!(windows) {
        format!("C:\\dummy\\{}", tail.replace('/', "\\"))
    } else {
        format!("/dummy/{tail}")
    }
}

/// The roots these cases share, each absolute on whichever platform is
/// running. Nothing here is created, opened or resolved.
fn root() -> String {
    abs("absolute/store")
}

fn package_root() -> String {
    abs("absolute/pkg")
}

fn candidate_a() -> String {
    abs("install/a")
}

fn candidate_b() -> String {
    abs("install/b")
}

fn ok(payload: Value) -> Value {
    dispatch(OP, &payload).expect("answered")
}

fn err(payload: Value) -> &'static str {
    dispatch(OP, &payload).expect_err("refused")
}

#[test]
fn u1_case1_a_relative_root_is_refused_by_name() {
    let answer = err(json!({
        "root": "relative/store",
        "observed": {"store": null, "candidates": null}
    }));
    assert_eq!(answer, "capture_inventory/root_not_absolute");
}

/// Case 2. An absolute root that is not there is refused as unreadable — and
/// the refusal creates nothing. The path is checked on disk *by the test*, not
/// by the op: the op is given the absence as a fact (`F.md:123`).
#[test]
fn u1_case2_an_absent_root_is_unreadable_and_no_directory_is_created() {
    let absent = std::env::temp_dir().join("u1-capture-absent-root-dummy");
    let _ = std::fs::remove_dir_all(&absent);
    let answer = err(json!({
        "root": absent.to_str().expect("utf-8 dummy path"),
        "observed": {"store": {"present": false}, "candidates": null}
    }));
    assert_eq!(answer, "capture_inventory/root_unreadable");
    assert!(
        !absent.exists(),
        "the op must not create the root it refuses"
    );
}

/// A synthetic store that is complete: present, declaring this build's layout,
/// and with every entry it declares actually counted. Dummy numbers.
fn valid_store() -> Value {
    json!({"present": true, "schema_version": 1, "entries_seen": 3, "entries_declared": 3})
}

/// One trusted installation: it has the lookup this op's caller would use.
fn one_trusted_candidate() -> Value {
    json!([{"path": candidate_a(), "version": "0.0.0-dummy", "has_run_inventory": true}])
}

fn request(root: &str) -> Value {
    json!({
        "root": root,
        "observed": {"store": valid_store(), "candidates": one_trusted_candidate()}
    })
}

/// Case 3 (F07-N). The valid store is E2E02's 대조군: it answers, and the
/// answer is a success with its own layout number.
#[test]
fn u1_case3_a_valid_store_with_one_trusted_candidate_is_complete_and_exits_zero() {
    let answer = ok(request(&root()));
    assert_eq!(answer["schema_version"], 1);
    assert_eq!(answer["state"], "complete");
    assert_eq!(answer["exit"], 0);
    assert_eq!(answer["complete"], true);
    assert_eq!(answer["entries"], 3);
    assert_eq!(answer["blockers"], json!([]));
}

/// Case 4 (F07-N). The same store asked from two different working directories
/// answers byte-identically: the op reads no cwd, so there is nothing for a cwd
/// to change. Compared as serialized bytes, not field by field.
#[test]
fn u1_case4_the_same_store_answers_byte_identically_from_two_cwds() {
    let root = root();
    let before = std::env::current_dir().expect("a cwd");
    // The two directories are only required to be different and to exist.
    // The filesystem root is spelled by walking up from the cwd rather than
    // written as `/`, which names a different thing on each platform.
    let top = before.ancestors().last().expect("a root").to_path_buf();
    std::env::set_current_dir(&top).expect("cwd 1");
    let first = serde_json::to_vec(&ok(request(&root))).expect("serialized");
    std::env::set_current_dir(std::env::temp_dir()).expect("cwd 2");
    let second = serde_json::to_vec(&ok(request(&root))).expect("serialized");
    std::env::set_current_dir(before).expect("cwd restored");
    assert_eq!(first, second);
}

/// Case 5 (F07-B). A readable but empty directory is not a store: it declares
/// no layout. Exit 3, not 0 and not 2 — and the call leaves the directory
/// exactly as empty as it found it (`F.md:123`: nothing is initialised).
#[test]
fn u1_case5_an_empty_directory_is_an_invalid_store_at_exit_three() {
    let dir = std::env::temp_dir().join("u1-capture-empty-store-dummy");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("the test lays the directory down");
    let answer = ok(json!({
        "root": dir.to_str().expect("utf-8 dummy path"),
        "observed": {
            "store": {"present": true, "schema_version": null, "entries_seen": null,
                      "entries_declared": null},
            "candidates": one_trusted_candidate()
        }
    }));
    assert_eq!(answer["state"], "invalid_store");
    assert_eq!(answer["exit"], 3);
    assert_eq!(answer["complete"], false);
    assert_eq!(
        answer["entries"],
        Value::Null,
        "nothing was counted to report"
    );
    let left = std::fs::read_dir(&dir).expect("still there").count();
    assert_eq!(left, 0, "no data file may appear");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Case 6 (F07-CH). No candidate carries the lookup, so nothing can be asked.
/// That is a refusal about the *installation*, exit 2, and it must not collapse
/// into case 5's verdict about the *store*: neither is a success, and the two
/// say different things about what to do next.
#[test]
fn u1_case6_a_candidate_without_the_lookup_is_module_unavailable_not_invalid_store() {
    let answer = err(json!({
        "root": root(),
        "observed": {
            "store": valid_store(),
            "candidates": [
                {"path": candidate_a(), "version": "0.0.0-dummy",
                 "has_run_inventory": false}
            ]
        }
    }));
    assert_eq!(answer, "capture_inventory/module_unavailable");
    assert_ne!(answer, "capture_inventory/invalid_store");
}

/// Case 6, second half: an observed-but-empty candidate list is the same
/// refusal — there is nothing to ask — and still not a store verdict.
#[test]
fn u1_case6_an_empty_candidate_list_is_also_module_unavailable() {
    let answer = err(json!({
        "root": root(),
        "observed": {"store": valid_store(), "candidates": []}
    }));
    assert_eq!(answer, "capture_inventory/module_unavailable");
}

/// Case 7 (`F.md:121`). Two candidates with different versions are diagnosed,
/// never chosen between — and neither path nor version is echoed, so no caller
/// can read a pick out of the answer.
#[test]
fn u1_case7_two_versions_are_diagnosed_and_never_picked_between() {
    let answer = err(json!({
        "root": root(),
        "observed": {
            "store": valid_store(),
            "candidates": [
                {"path": candidate_a(), "version": "0.0.0-dummy",
                 "has_run_inventory": true},
                {"path": candidate_b(), "version": "0.0.1-dummy",
                 "has_run_inventory": true}
            ]
        }
    }));
    assert_eq!(answer, "capture_inventory/ambiguous_install");
    assert!(
        !answer.contains("dummy/install"),
        "no candidate is named back"
    );
}

/// Two candidates at the *same* version are not ambiguous: there is one version
/// in play, so there is nothing to choose.
#[test]
fn u1_case7_two_candidates_at_one_version_are_not_ambiguous() {
    let answer = ok(json!({
        "root": root(),
        "observed": {
            "store": valid_store(),
            "candidates": [
                {"path": candidate_a(), "version": "0.0.0-dummy",
                 "has_run_inventory": true},
                {"path": candidate_b(), "version": "0.0.0-dummy",
                 "has_run_inventory": false}
            ]
        }
    }));
    assert_eq!(answer["state"], "complete");
}

/// Case 8. `observed.store = null` is "nobody looked", and an unlooked store is
/// never answered as an empty one: it is a malformed invocation.
#[test]
fn u1_case8_an_unlooked_store_is_an_invalid_invocation_and_never_empty() {
    let answer = err(json!({
        "root": root(),
        "observed": {"store": null, "candidates": one_trusted_candidate()}
    }));
    assert_eq!(answer, "capture_inventory/invalid_invocation");
    assert_ne!(answer, "capture_inventory/root_unreadable");
}

/// Controller decision 2, asserted as one case: not-looked, not-readable and
/// readable-but-not-a-store are three different answers. Collapsing any two of
/// them is how "there is no store" starts meaning "I never looked".
#[test]
fn u1_decision2_unlooked_unreadable_and_invalid_store_are_three_answers() {
    let unlooked = err(json!({
        "root": root(),
        "observed": {"store": null, "candidates": one_trusted_candidate()}
    }));
    let unreadable = err(json!({
        "root": root(),
        "observed": {"store": {"present": false}, "candidates": one_trusted_candidate()}
    }));
    let not_a_store = ok(json!({
        "root": root(),
        "observed": {
            "store": {"present": true, "schema_version": null, "entries_seen": null,
                      "entries_declared": null},
            "candidates": one_trusted_candidate()
        }
    }));
    assert_eq!(unlooked, "capture_inventory/invalid_invocation");
    assert_eq!(unreadable, "capture_inventory/root_unreadable");
    assert_eq!(not_a_store["state"], "invalid_store");
    assert_ne!(unlooked, unreadable);
}

/// Case 9. The two malformations of `limit` keep their own names: a value that
/// is not an integer at all, and an integer that cannot mean a bound. Neither
/// is coerced, and neither is treated as "no limit".
#[test]
fn u1_case9_a_non_integer_limit_and_a_negative_limit_are_different_refusals() {
    let not_integer = err(json!({
        "root": root(),
        "limit": true,
        "observed": {"store": valid_store(), "candidates": one_trusted_candidate()}
    }));
    let negative = err(json!({
        "root": root(),
        "limit": -1,
        "observed": {"store": valid_store(), "candidates": one_trusted_candidate()}
    }));
    assert_eq!(not_integer, "capture_inventory/limit_must_be_integer");
    assert_eq!(negative, "capture_inventory/invalid_invocation");
    assert_ne!(not_integer, negative);
}

/// A count that is not a non-negative integer is a malformed invocation too,
/// never a zero (controller decision 3).
#[test]
fn u1_case9_a_negative_count_is_an_invalid_invocation_and_never_a_zero() {
    let answer = err(json!({
        "root": root(),
        "observed": {
            "store": {"present": true, "schema_version": 1, "entries_seen": -2,
                      "entries_declared": 3},
            "candidates": one_trusted_candidate()
        }
    }));
    assert_eq!(answer, "capture_inventory/invalid_invocation");
}

/// Case 10 (F07-X). The caller reports that its own lookup threw. That is its
/// own failure: the module was there (unlike case 6) and the invocation was
/// well formed (unlike case 9), so neither of those names may be reused.
#[test]
fn u1_case10_a_reported_throw_is_inventory_failed_and_not_the_other_two() {
    let answer = err(json!({
        "root": root(),
        "observed": {
            "store": valid_store(),
            "candidates": one_trusted_candidate(),
            "inventory_error": true
        }
    }));
    assert_eq!(answer, "capture_inventory/inventory_failed");
    assert_ne!(answer, "capture_inventory/module_unavailable");
    assert_ne!(answer, "capture_inventory/invalid_invocation");
}

/// The other side of case 10: a lookup that ran and did not throw is not a
/// failure, and a lookup nobody ran is not a success either.
#[test]
fn u1_case10_an_unrun_lookup_is_not_read_as_a_lookup_that_did_not_throw() {
    let ran_clean = ok(json!({
        "root": root(),
        "observed": {
            "store": valid_store(), "candidates": one_trusted_candidate(),
            "inventory_error": false
        }
    }));
    assert_eq!(ran_clean["state"], "complete");
    let never_run = err(json!({
        "root": root(),
        "observed": {
            "store": valid_store(), "candidates": one_trusted_candidate(),
            "inventory_error": null
        }
    }));
    assert_eq!(never_run, "capture_inventory/invalid_invocation");
}

fn partly_read_store() -> Value {
    json!({"present": true, "schema_version": 1, "entries_seen": 2, "entries_declared": 5})
}

/// Case 11 (F07-R). Fewer entries seen than the store declares is `partial`,
/// exit 3 — a named shortfall, not a smaller success.
#[test]
fn u1_case11_fewer_entries_than_declared_is_partial_at_exit_three() {
    let answer = ok(json!({
        "root": root(),
        "observed": {"store": partly_read_store(), "candidates": one_trusted_candidate()}
    }));
    assert_eq!(answer["state"], "partial");
    assert_eq!(answer["exit"], 3);
    assert_eq!(answer["complete"], false);
    assert_eq!(answer["entries"], 2);
    assert_eq!(answer["blockers"], json!(["entries_seen_below_declared"]));
}

/// Case 11, second half: two successive partials are independent. Nothing is
/// carried from the first answer into the second, so the second never reports
/// the two added together.
#[test]
fn u1_case11_a_partial_is_never_merged_with_a_prior_partial() {
    let payload = json!({
        "root": root(),
        "observed": {"store": partly_read_store(), "candidates": one_trusted_candidate()}
    });
    let first = ok(payload.clone());
    let second = ok(payload);
    assert_eq!(first, second);
    assert_eq!(second["entries"], 2, "never 4, and never 5");
}

/// Decision 3's other two arms, which are not the same answer as case 11: a
/// declared count nobody read is `partial` with its own blocker, and a store
/// claiming fewer entries than were counted contradicts itself.
#[test]
fn u1_case11_an_unread_declared_count_is_partial_and_a_contradiction_is_invalid() {
    let unread = ok(json!({
        "root": root(),
        "observed": {
            "store": {"present": true, "schema_version": 1, "entries_seen": 2},
            "candidates": one_trusted_candidate()
        }
    }));
    assert_eq!(unread["state"], "partial");
    assert_eq!(unread["blockers"], json!(["entries_declared_not_observed"]));
    let contradiction = ok(json!({
        "root": root(),
        "observed": {
            "store": {"present": true, "schema_version": 1, "entries_seen": 9,
                      "entries_declared": 5},
            "candidates": one_trusted_candidate()
        }
    }));
    assert_eq!(contradiction["state"], "invalid_store");
    assert_eq!(contradiction["exit"], 3);
}

/// The engine binary of this build, as the acceptance route finds it.
fn engine_binary() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("release")
        .join(format!("aigentry-runtime{}", std::env::consts::EXE_SUFFIX))
}

/// Case 12 — restart. The identical request, sent to two *separate* engine
/// processes, settles identically: each process is started, answers, and ends,
/// so there is nowhere for state to survive between the two calls.
#[test]
fn u1_case12_the_identical_request_after_a_restart_answers_identically() {
    let engine = engine_binary();
    if !engine.exists() {
        // The release engine is built by the same command set as these cases;
        // saying so beats passing silently on a missing binary.
        panic!("build the release engine first: {}", engine.display());
    }
    let frame = json!({
        "version": 1, "id": "u1-restart-dummy", "op": OP,
        "payload": {
            "root": root(),
            "observed": {"store": partly_read_store(), "candidates": one_trusted_candidate()}
        }
    });
    let line = format!("{frame}\n");
    let first = engine_answer(&engine, &line);
    let second = engine_answer(&engine, &line);
    assert_eq!(first, second, "a restarted engine answers the same bytes");
    let parsed: Value = serde_json::from_slice(&first).expect("one JSON line");
    assert_eq!(parsed["result"]["state"], "partial");
    assert_eq!(parsed["result"]["entries"], 2, "never 4 after the restart");
}

/// One process, one request, one terminal answer; the process ends on its own.
fn engine_answer(engine: &std::path::Path, line: &str) -> Vec<u8> {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let mut child = Command::new(engine)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("the engine starts");
    child
        .stdin
        .take()
        .expect("stdin")
        .write_all(line.as_bytes())
        .expect("the request is written");
    let out = child.wait_with_output().expect("the engine ends");
    assert!(out.status.success(), "the engine exits cleanly");
    out.stdout
}

/// The engine route reaches this kernel and renders its own names — the arm is
/// what E2E02 step 4 travels along, so it is asserted, not assumed.
#[test]
fn u1_the_route_reaches_the_kernel_and_answers_its_own_names() {
    let answer = aigentry_runtime::route(OP, &request(&root())).expect("routed");
    assert_eq!(answer["schema_version"], 1);
    assert_eq!(answer["state"], "complete");
    assert_eq!(answer["exit"], 0);
}

/// An op this module does not own runs nothing at all.
#[test]
fn u1_an_op_this_module_does_not_own_is_refused_without_running_anything() {
    let answer = dispatch("status-checks", &request(&root())).expect_err("refused");
    assert_eq!(answer, "capture_inventory/unsupported-op");
}

/// A payload that is not an object is refused before any fact is read.
#[test]
fn u1_a_payload_that_is_not_an_object_is_refused_by_its_own_name() {
    let answer = dispatch(OP, &json!([])).expect_err("refused");
    assert_eq!(answer, "capture_inventory/payload_must_be_object");
}

/// `--limit` bounds the answer without turning a truncated view into a complete
/// one: everything declared was seen, yet the answer does not carry it all.
#[test]
fn u1_a_limit_truncates_the_answer_and_never_leaves_it_complete() {
    let mut payload = request(&root());
    payload["limit"] = json!(2);
    let answer = ok(payload);
    assert_eq!(answer["entries"], 2, "capped at the caller's bound");
    assert_eq!(answer["state"], "partial");
    assert_eq!(answer["complete"], false);
    assert_eq!(answer["blockers"], json!(["limit_reached"]));
}

/// A well-formed store at which nothing was counted is `unusable`: the fourth
/// state exists so that "nobody counted" is not reported as "there is nothing".
#[test]
fn u1_a_store_nobody_counted_is_unusable_and_not_an_empty_one() {
    let answer = ok(json!({
        "root": root(),
        "observed": {
            "store": {"present": true, "schema_version": 1, "entries_declared": 5},
            "candidates": one_trusted_candidate()
        }
    }));
    assert_eq!(answer["state"], "unusable");
    assert_eq!(answer["exit"], 3);
    assert_eq!(answer["entries"], Value::Null);
    assert_eq!(answer["blockers"], json!(["entries_seen_not_observed"]));
}

/// A `package_root` that is given must be absolute too (`03-sources.md:23`),
/// and an absent one is not a malformed one.
#[test]
fn u1_a_relative_package_root_is_refused_and_an_absent_one_is_fine() {
    let mut payload = request(&root());
    payload["package_root"] = json!("relative/pkg");
    assert_eq!(
        dispatch(OP, &payload).expect_err("refused"),
        "capture_inventory/root_not_absolute"
    );
    payload["package_root"] = json!(package_root());
    assert_eq!(ok(payload)["state"], "complete");
}

/// Every root these cases send must be one this engine calls absolute, by the
/// same rule the engine itself applies. A fixture that is not is refused as
/// `root_not_absolute` before the facts the case is about are ever read, and
/// the case then proves nothing while still reporting a failure of its own
/// name.
#[test]
fn u1_the_fixture_roots_are_absolute_by_the_engines_own_rule() {
    for fixture in [root(), package_root(), candidate_a(), candidate_b()] {
        assert!(
            std::path::Path::new(&fixture).is_absolute(),
            "{fixture} is not absolute here, so every case using it would be \
             refused as capture_inventory/root_not_absolute"
        );
    }
}

/// The mirror of the rule above, and the reason the fixtures are generated
/// rather than written out: a path in the *other* platform's shape is refused
/// by name. On unix this sends the Windows shape; on Windows, the unix one.
#[test]
fn u1_a_root_in_the_other_platforms_shape_is_refused_by_name() {
    let foreign = if cfg!(windows) {
        "/dummy/absolute/store"
    } else {
        "C:\\dummy\\absolute\\store"
    };
    let answer = err(json!({
        "root": foreign,
        "observed": {"store": valid_store(), "candidates": one_trusted_candidate()}
    }));
    assert_eq!(answer, "capture_inventory/root_not_absolute");
}
