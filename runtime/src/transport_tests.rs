//! transport_tests.rs — D01 capability judgement + D05 handoff contract tests.
//! Task 1384 / r75c3-1.
//!
//! Build & run (no Cargo, no dependencies):
//!     rustc --test --edition 2021 -o "$TMPDIR/transport_tests" transport_tests.rs \
//!       && "$TMPDIR/transport_tests"
//!
//!   baseline_*  — must PASS. Every expected value comes from `legacy.rs`,
//!                 which transcribes what ch/ch-handoff.log and
//!                 ch/ch-registry.log measured from the staged sources.
//!   contract_*  — must FAIL on the baseline, each for a behavioural reason.

#![allow(dead_code)]

// Integration import: the domain under test is this file's parent module
// (`transport`), not a `#[path]`-included second copy of it. `super::` is the
// portable spelling of that parent — it resolves both when `transport.rs` is
// compiled standalone with `rustc --test` and when it is a module of the
// `aigentry_runtime` lib. (`use super as transport;` is rejected by the
// standalone build, where that parent is the crate root.)
#[path = "legacy.rs"]
mod legacy;

use super::{
    allowed_targets, capability_report, satisfies, Action, Basis, Consumer, DaemonMeta,
    HandoffStatus, HandoffStore, Message, PatchRequest, Probe, Support, Synthesis,
};

const OWNER: &str = "sess-A";
const OTHER: &str = "sess-B";

/// The action the ORC boot path gates on an `inject-bound-v1` daemon.
const INJECT_BOUND: Action = Action {
    name: "inject",
    required_verbs: &["inject-bound-v1"],
};

fn synthesis() -> Option<Synthesis> {
    Some(Synthesis {
        tasks: vec!["t1".into()],
    })
}

/// Drive a fresh store to `status`, exactly as the node harness did.
fn reach(status: HandoffStatus) -> (HandoffStore, String) {
    let mut store = HandoffStore::new();
    let id = store.create(synthesis()).expect("create");
    match status {
        HandoffStatus::Pending => {}
        HandoffStatus::Claimed => {
            store.claim(&id, Some(OWNER)).expect("claim");
        }
        HandoffStatus::Failed => {
            store.claim(&id, Some(OWNER)).expect("claim");
            store
                .patch_legacy(&id, PatchRequest::status("failed"))
                .expect("claimed -> failed");
        }
        HandoffStatus::Executing | HandoffStatus::Completed => {
            store.claim(&id, Some(OWNER)).expect("claim");
            store
                .patch_legacy(&id, PatchRequest::status("executing"))
                .expect("claimed -> executing");
            if status == HandoffStatus::Completed {
                store
                    .patch_legacy(&id, PatchRequest::status("completed"))
                    .expect("executing -> completed");
            }
        }
    }
    (store, id)
}

fn status_of(name: &str) -> HandoffStatus {
    HandoffStatus::parse(name).unwrap_or_else(|| panic!("{name} is not a modelled status"))
}

// ===========================================================================
// baseline — the measured legacy subset (expected PASS)
// ===========================================================================

/// D05-CH-7: the domain table is the table that was measured, not a guess.
#[test]
fn baseline_d05ch_transition_table_matches_the_measured_table() {
    for (from, expected) in legacy::ACCEPTED.iter() {
        let actual: Vec<&str> = allowed_targets(status_of(from))
            .iter()
            .map(|s| s.as_str())
            .collect();
        assert_eq!(&actual[..], *expected, "accepted targets from {from}");
    }
}

/// The whole 5x7 matrix, including the two status names the server does not
/// model (`in_progress`, `cancelled`), compared against the measured codes.
#[test]
fn baseline_d05ch_full_patch_matrix_matches_the_measured_http_codes() {
    for from in legacy::STATUSES.iter() {
        for to in legacy::PATCH_TARGETS.iter() {
            let (mut store, id) = reach(status_of(from));
            let before = store.get(&id).expect("record").status;
            let outcome = store.patch_legacy(&id, PatchRequest::status(to));
            let after = store.get(&id).expect("record").status;

            let http = match &outcome {
                Ok(_) => legacy::HTTP_OK,
                Err(rejected) => rejected.http,
            };
            assert_eq!(http, legacy::http_for(from, to), "PATCH {from} -> {to}");

            if http == legacy::HTTP_OK {
                assert_eq!(
                    after.as_str(),
                    *to,
                    "{from} -> {to} must store the new status"
                );
            } else {
                assert_eq!(
                    after, before,
                    "a refused {from} -> {to} must not move the status"
                );
            }
        }
    }
}

/// D05-CH-2/4/5/6: creation and lookup refusals keep their distinct codes.
#[test]
fn baseline_d05ch_creation_and_lookup_refusals() {
    let mut store = HandoffStore::new();
    let missing = store.create(None).expect_err("synthesis is required");
    assert_eq!(missing.http, legacy::HTTP_BAD_REQUEST);

    assert_eq!(
        store.get("nope").expect_err("unknown id").http,
        legacy::HTTP_NOT_FOUND
    );
    assert_eq!(
        store
            .patch_legacy("nope", PatchRequest::status("claimed"))
            .expect_err("unknown id")
            .http,
        legacy::HTTP_NOT_FOUND
    );
    assert_eq!(
        store
            .claim("nope", Some(OWNER))
            .expect_err("unknown id")
            .http,
        legacy::HTTP_NOT_FOUND
    );

    let id = store.create(synthesis()).expect("valid create");
    assert_eq!(
        store.get(&id).expect("record").status,
        HandoffStatus::Pending
    );
}

/// D05-B: 서로 다른 두 세션이 claim하면 한 번만 성공하고 두 번째는 409로
/// 기존 주체를 보존한다.
#[test]
fn baseline_d05b_second_claim_is_409_and_preserves_the_first_owner() {
    let mut store = HandoffStore::new();
    let id = store.create(synthesis()).expect("create");

    assert_eq!(
        store.claim(&id, Some(OWNER)).expect("first claim"),
        HandoffStatus::Claimed
    );

    let rejected = store.claim(&id, Some(OTHER)).expect_err("second claim");
    assert_eq!(rejected.http, legacy::HTTP_CONFLICT);
    assert_eq!(rejected.claimed_by.as_deref(), Some(OWNER));
    assert_eq!(
        store.get(&id).expect("record").claimed_by.as_deref(),
        Some(OWNER)
    );
}

/// D05-B-4 vs D05-B-5: the 409 is decided BEFORE the missing-agent 400.
/// Collapsing the order would change the code a client sees.
#[test]
fn baseline_d05b_claim_check_order_is_conflict_before_missing_agent() {
    let mut pending = HandoffStore::new();
    let id = pending.create(synthesis()).expect("create");
    assert_eq!(
        pending
            .claim(&id, None)
            .expect_err("pending, no agent id")
            .http,
        legacy::HTTP_BAD_REQUEST
    );

    let (mut claimed, cid) = reach(HandoffStatus::Claimed);
    let rejected = claimed.claim(&cid, None).expect_err("claimed, no agent id");
    assert_eq!(rejected.http, legacy::HTTP_CONFLICT);
    assert_eq!(rejected.claimed_by.as_deref(), Some(OWNER));
}

/// D05-X-1: a refused transition also drops the message and result that rode
/// along with it — state and progress history stay exactly as they were.
#[test]
fn baseline_d05x_refused_transition_discards_its_message_and_result() {
    let (mut store, id) = reach(HandoffStatus::Claimed);
    let rejected = store
        .patch_legacy(
            &id,
            PatchRequest::status("completed")
                .and_message(Message::new("illegal"))
                .and_result("r-1"),
        )
        .expect_err("claimed -> completed is refused");
    assert_eq!(rejected.http, legacy::HTTP_BAD_REQUEST);

    let record = store.get(&id).expect("record");
    assert_eq!(record.status, HandoffStatus::Claimed);
    assert!(
        record.progress.is_empty(),
        "progress must be untouched, got {:?}",
        record.progress
    );
    assert_eq!(record.result, None);
}

/// D05 경계: 종결 뒤 추가 상태 전이를 허용하지 않는다.
#[test]
fn baseline_d05_terminal_states_accept_no_further_transition() {
    for terminal in [HandoffStatus::Completed, HandoffStatus::Failed] {
        assert!(
            allowed_targets(terminal).is_empty(),
            "{terminal:?} must be terminal"
        );
        let (mut store, id) = reach(terminal);
        for to in legacy::PATCH_TARGETS.iter() {
            let rejected = store
                .patch_legacy(&id, PatchRequest::status(to))
                .expect_err("a terminal record accepts nothing");
            assert_eq!(rejected.http, legacy::HTTP_BAD_REQUEST);
        }
        assert_eq!(store.get(&id).expect("record").status, terminal);
    }
}

/// D05-R-3: an empty status string is "no status field", not a transition.
#[test]
fn baseline_d05r_empty_status_string_is_not_a_transition() {
    let (mut store, id) = reach(HandoffStatus::Claimed);
    let status = store
        .patch_legacy(
            &id,
            PatchRequest {
                status: Some(String::new()),
                ..Default::default()
            },
        )
        .expect("an empty status field is accepted and ignored");
    assert_eq!(status, HandoffStatus::Claimed);
    assert!(store.get(&id).expect("record").progress.is_empty());
}

/// D05-L-2: listing filters on the stored status.
#[test]
fn baseline_d05l_status_filter_selects_only_matching_records() {
    let mut store = HandoffStore::new();
    let a = store.create(synthesis()).expect("create a");
    let b = store.create(synthesis()).expect("create b");
    store.claim(&b, Some(OWNER)).expect("claim b");

    assert_eq!(store.list(None), vec![a.clone(), b.clone()]);
    assert_eq!(store.list(Some(HandoffStatus::Pending)), vec![a]);
    assert_eq!(store.list(Some(HandoffStatus::Claimed)), vec![b]);
}

/// D01-CH-8/9/10: the two declared requirements, applied to the one staged
/// version, really do disagree. This is version arithmetic the legacy paths
/// already have, so it must hold today.
#[test]
fn baseline_d01ch_hub_and_orchestrator_requirements_disagree_on_the_staged_version() {
    let installed = legacy::INSTALLED_TELEPTY_VERSION;
    assert_eq!(
        satisfies(Consumer::Hub, installed),
        legacy::HUB_RANGE_SATISFIED
    );
    assert_eq!(
        satisfies(Consumer::Orchestrator, installed),
        legacy::ORC_MIN_SATISFIED
    );
    assert_eq!(
        satisfies(Consumer::Hub, installed) != satisfies(Consumer::Orchestrator, installed),
        legacy::VERSION_VERDICTS_CONFLICT
    );

    // ^0.8.5 is locked to the 0.8 minor; the ORC minimum is not.
    assert!(satisfies(Consumer::Hub, "0.8.9"));
    assert!(!satisfies(Consumer::Hub, "0.8.4"));
    assert!(!satisfies(Consumer::Orchestrator, "0.8.9"));
    assert!(satisfies(Consumer::Orchestrator, "0.11.1"));
    assert!(!satisfies(Consumer::Orchestrator, "0.11.0"));
    assert!(!satisfies(Consumer::Hub, "not-a-version"));
}

/// D01 상태와 복구: 미탐색 대상은 어떤 동작도 활성화하지 않는다.
#[test]
fn baseline_d01_nothing_discovered_enables_nothing() {
    let report = capability_report(&Probe::default(), &INJECT_BOUND);
    assert_eq!(report.support_for(Consumer::Hub), Support::Unsupported);
    assert_eq!(
        report.support_for(Consumer::Orchestrator),
        Support::Unsupported
    );
    assert_eq!(report.basis_for(Consumer::Hub), Basis::NoObservation);
    assert!(!report.enabled());
}

/// D01-CH-13: the two vocabularies share no name, so one verb list cannot be
/// used to answer the other side's question.
#[test]
fn baseline_d01ch_capability_vocabularies_do_not_overlap() {
    let overlap = legacy::ORC_REQUIRED_VERBS
        .iter()
        .filter(|v| legacy::PTY_ROUTE_VERBS.contains(v))
        .count();
    assert_eq!(overlap, legacy::VERB_NAME_OVERLAP);
}

// ===========================================================================
// contract — not implemented yet (expected RED, behavioural)
// ===========================================================================

/// D01-CH: HUB ^0.8.5와 ORC 0.11.1 이상 검사를 **각 실행 경로에 적용해 충돌을
/// 기록한다**. The baseline collapses both paths into one verdict taken from the
/// CLI version string, so the conflict disappears.
#[test]
fn contract_d01ch_each_execution_path_is_judged_separately_and_the_conflict_recorded() {
    let probe = Probe {
        cli_version: Some(legacy::INSTALLED_TELEPTY_VERSION.to_string()),
        daemon_meta: Some(DaemonMeta {
            version: legacy::INSTALLED_TELEPTY_VERSION.to_string(),
            generation: 1,
            verbs: legacy::ORC_REQUIRED_VERBS
                .iter()
                .map(|v| v.to_string())
                .collect(),
        }),
    };
    let report = capability_report(&probe, &INJECT_BOUND);

    assert_eq!(
        report.support_for(Consumer::Hub),
        Support::Unsupported,
        "{} does not satisfy the HUB range {}",
        legacy::INSTALLED_TELEPTY_VERSION,
        legacy::HUB_RANGE_TEXT
    );
    assert_eq!(
        report.support_for(Consumer::Orchestrator),
        Support::Supported,
        "{} satisfies the ORC minimum {}",
        legacy::INSTALLED_TELEPTY_VERSION,
        legacy::ORC_MIN_TEXT
    );
    assert!(
        report.conflict,
        "the disagreement between the two paths must be recorded"
    );
    assert!(
        !report.enabled(),
        "a conflicted judgement must not enable the action"
    );
}

/// D01-B: 정상 CLI와 중단된 데몬은 설치됨·서비스 중단으로 분리한다.
/// A version string is not a running service: the verdict must be Unknown.
#[test]
fn contract_d01b_a_dead_daemon_is_unknown_not_supported() {
    let probe = Probe {
        cli_version: Some("0.11.4".to_string()),
        daemon_meta: None,
    };
    let report = capability_report(&probe, &INJECT_BOUND);

    assert_eq!(
        report.support_for(Consumer::Orchestrator),
        Support::Unknown,
        "an unanswered /api/meta is 미확인, not 지원"
    );
    assert_ne!(
        report.basis_for(Consumer::Orchestrator),
        Basis::CliVersionOnly,
        "D01 TDD: a verdict must not rest on the version string alone"
    );
    assert!(!report.enabled());
}

/// D01-X: 요구 verb가 없으면 해당 실행을 거절하고 부족 요건만 표시한다.
/// The staged daemon advertises route-side names only (D01-CH-12/13).
#[test]
fn contract_d01x_a_missing_required_verb_refuses_the_action() {
    let probe = Probe {
        cli_version: Some("0.11.4".to_string()),
        daemon_meta: Some(DaemonMeta {
            version: "0.11.4".to_string(),
            generation: 1,
            verbs: legacy::PTY_ROUTE_VERBS
                .iter()
                .map(|v| v.to_string())
                .collect(),
        }),
    };
    let report = capability_report(&probe, &INJECT_BOUND);

    assert_eq!(
        report.support_for(Consumer::Orchestrator),
        Support::Unsupported
    );
    assert_eq!(
        report.missing_verbs,
        vec!["inject-bound-v1".to_string()],
        "the refusal must name the missing requirement"
    );
    assert!(!report.enabled(), "{} must not run", INJECT_BOUND.name);
}

/// D05 경계: claim과 상태만 바꾸는 PATCH를 동일한 소유 증명으로 쓰지 않는다.
/// Measured D05-OWN-1/2: PATCH walks pending -> claimed with no
/// `agent_session_id` and leaves `claimed_by` null.
#[test]
fn contract_d05_patch_cannot_claim_without_an_ownership_proof() {
    let mut store = HandoffStore::new();
    let id = store.create(synthesis()).expect("create");

    let rejected = store
        .patch(&id, PatchRequest::status("claimed"))
        .err()
        .unwrap_or_else(|| panic!("PATCH pending -> claimed without an owner must be refused"));
    assert!(
        rejected.http == legacy::HTTP_BAD_REQUEST || rejected.http == legacy::HTTP_CONFLICT,
        "expected 400 or 409, got {}",
        rejected.http
    );
    let record = store.get(&id).expect("record");
    assert_eq!(record.status, HandoffStatus::Pending);
    assert_eq!(record.claimed_by, None);
}

/// D05 상태와 복구: executing is reached by the session that claimed it.
/// Measured D05-OWN-3: today any caller can drive claimed -> executing.
#[test]
fn contract_d05_executing_transition_requires_the_claiming_session() {
    let (mut store, id) = reach(HandoffStatus::Claimed);
    assert_eq!(
        store.get(&id).expect("record").claimed_by.as_deref(),
        Some(OWNER)
    );

    let rejected = store
        .patch(&id, PatchRequest::status("executing").by(OTHER))
        .err()
        .unwrap_or_else(|| panic!("{OTHER} does not own this handoff and must not start it"));
    assert_eq!(rejected.http, legacy::HTTP_CONFLICT);
    assert_eq!(
        store.get(&id).expect("record").status,
        HandoffStatus::Claimed
    );

    // the owner still may
    assert_eq!(
        store
            .patch(&id, PatchRequest::status("executing").by(OWNER))
            .expect("the owner may start"),
        HandoffStatus::Executing
    );
}

/// D05-R: PATCH 응답을 잃고 다시 보내도 이미 반영된 메시지를 중복 추가하지 않는다.
/// Measured D05-R-1/2: the replay appends a second identical progress entry.
#[test]
fn contract_d05r_a_replayed_progress_message_is_not_appended_twice() {
    let (mut store, id) = reach(HandoffStatus::Claimed);
    let message = Message::with_id("step-1", "msg-1");

    store
        .patch(
            &id,
            PatchRequest::status("executing")
                .by(OWNER)
                .and_message(message.clone()),
        )
        .expect("claimed -> executing with progress");
    store
        .patch(&id, PatchRequest::message(message).by(OWNER))
        .expect("the lost-response replay is answered");

    let record = store.get(&id).expect("record");
    assert_eq!(
        record.progress.len(),
        1,
        "msg-1 was already recorded; got {:?}",
        record
            .progress
            .iter()
            .map(|p| p.message.clone())
            .collect::<Vec<_>>()
    );
    assert_eq!(record.status, HandoffStatus::Executing);
}

// ===========================================================================
// regression — both policies, one input, one run
// ===========================================================================

/// The two policies are asked the SAME question on the SAME starting state in
/// a single test: `PATCH {status: "claimed"}` against a fresh pending record.
///
/// They must answer differently and both answers must hold at once —
/// `patch_legacy` keeps the measured Telepty v0.11.4 compatibility (200,
/// pending -> claimed, `claimed_by` stays null), while the strict local
/// adapter refuses it because a status PATCH carries no claim proof. This is
/// the case that cannot be expressed with one shared `patch`.
#[test]
fn regression_both_patch_policies_disagree_on_the_same_pending_to_claimed_input() {
    let request = || PatchRequest::status("claimed");

    // legacy policy — accepted, exactly as measured
    let mut legacy_store = HandoffStore::new();
    let legacy_id = legacy_store.create(synthesis()).expect("create");
    assert_eq!(
        legacy_store
            .patch_legacy(&legacy_id, request())
            .expect("legacy accepts pending -> claimed"),
        HandoffStatus::Claimed
    );
    let legacy_record = legacy_store.get(&legacy_id).expect("record");
    assert_eq!(legacy_record.status, HandoffStatus::Claimed);
    assert_eq!(
        legacy_record.claimed_by,
        None,
        "legacy PATCH confers no ownership ({})",
        legacy::PATCH_CONFERS_OWNERSHIP
    );

    // strict policy — same input, refused, record untouched
    let mut strict_store = HandoffStore::new();
    let strict_id = strict_store.create(synthesis()).expect("create");
    let rejected = strict_store
        .patch(&strict_id, request())
        .err()
        .unwrap_or_else(|| panic!("the strict adapter must refuse an unproven claim"));
    assert_eq!(rejected.http, legacy::HTTP_CONFLICT);
    let strict_record = strict_store.get(&strict_id).expect("record");
    assert_eq!(strict_record.status, HandoffStatus::Pending);
    assert_eq!(strict_record.claimed_by, None);

    // the claim route is still the one way to reach claimed under strict
    assert_eq!(
        strict_store
            .claim(&strict_id, Some(OWNER))
            .expect("claim route"),
        HandoffStatus::Claimed
    );
    assert_eq!(
        strict_store
            .get(&strict_id)
            .expect("record")
            .claimed_by
            .as_deref(),
        Some(OWNER)
    );
}

// ===========================================================================
// contract — D01 per-consumer activation (enabled_for)
// ===========================================================================

/// The ORC boot path's own action: the verbs `legacy.rs` records as required.
const ORC_ACTION: Action = Action {
    name: "orc-boot",
    required_verbs: &legacy::ORC_REQUIRED_VERBS,
};

fn meta(version: &str, generation: u64, verbs: &[&str]) -> DaemonMeta {
    DaemonMeta {
        version: version.to_string(),
        generation,
        verbs: verbs.iter().map(|v| v.to_string()).collect(),
    }
}

fn probe(cli: Option<&str>, m: Option<DaemonMeta>) -> Probe {
    Probe {
        cli_version: cli.map(|c| c.to_string()),
        daemon_meta: m,
    }
}

/// D01-N: 확인된 CLI와 데몬 기능이 모두 맞는 경우 요청 동작만 활성화되고
/// 관측 출처가 표시된다. The aggregate `enabled()` can never say yes here —
/// HUB ^0.8.5 and ORC >=0.11.1 are disjoint — so a caller that selects one
/// consumer needs its own per-path answer, with the basis it rests on.
#[test]
fn contract_d01n_one_consumer_is_enabled_on_matching_cli_and_daemon_verbs() {
    let installed = legacy::INSTALLED_TELEPTY_VERSION;
    let p = probe(
        Some(installed),
        Some(meta(installed, 7, &legacy::ORC_REQUIRED_VERBS)),
    );
    let report = capability_report(&p, &ORC_ACTION);

    assert!(
        report.enabled_for(Consumer::Orchestrator),
        "ORC {} + every required verb is the one activating case",
        installed
    );
    // Disagreement is preserved, not resolved: HUB stays out and the
    // aggregate still refuses.
    assert!(!report.enabled_for(Consumer::Hub));
    assert!(report.conflict);
    assert!(!report.enabled());
    // 관측 출처: the verdict names its basis and the generation it saw.
    assert_eq!(report.basis_for(Consumer::Orchestrator), Basis::DaemonMeta);
    assert_eq!(report.observed_generation, Some(7));
}

/// D01-X: 요구 verb가 없으면 해당 실행을 거절한다 — and two ways a version
/// string alone must not activate a path: no CLI discovered at all, and a
/// prerelease whose stability is not established.
#[test]
fn contract_d01x_missing_verb_absent_cli_and_prerelease_do_not_enable() {
    let installed = legacy::INSTALLED_TELEPTY_VERSION;

    // (a) 요구 verb 부족 — refuse and name the requirement, no install/restart.
    let short = capability_report(
        &probe(
            Some(installed),
            Some(meta(installed, 1, &legacy::ORC_REQUIRED_VERBS[..1])),
        ),
        &ORC_ACTION,
    );
    assert!(!short.enabled_for(Consumer::Orchestrator));
    assert_eq!(
        short.missing_verbs,
        legacy::ORC_REQUIRED_VERBS[1..]
            .iter()
            .map(|v| v.to_string())
            .collect::<Vec<_>>()
    );

    // (b) CLI 미발견: a daemon answer alone is not a usable consumer path.
    let no_cli = capability_report(
        &probe(None, Some(meta(installed, 1, &legacy::ORC_REQUIRED_VERBS))),
        &ORC_ACTION,
    );
    assert!(
        !no_cli.enabled_for(Consumer::Orchestrator),
        "no CLI must not report Supported"
    );
    assert_ne!(
        no_cli.support_for(Consumer::Orchestrator),
        Support::Supported
    );

    // (c) 미확정 prerelease is not a stable supported version.
    let pre = capability_report(
        &probe(
            Some("0.12.0-rc.1"),
            Some(meta("0.12.0-rc.1", 1, &legacy::ORC_REQUIRED_VERBS)),
        ),
        &ORC_ACTION,
    );
    assert!(
        !pre.enabled_for(Consumer::Orchestrator),
        "a prerelease must not be read as the stable release"
    );
}

/// D01-R: 메타 조회 중 연결이 끊어지면 다시 연결한 대상의 세대를 확인하기 전
/// 종전 기능을 재사용하지 않는다.
#[test]
fn contract_d01r_a_disconnect_invalidates_the_previous_generations_verdict() {
    let installed = legacy::INSTALLED_TELEPTY_VERSION;
    let verbs = legacy::ORC_REQUIRED_VERBS;

    let before = capability_report(
        &probe(Some(installed), Some(meta(installed, 7, &verbs))),
        &ORC_ACTION,
    );
    assert!(before.enabled_for(Consumer::Orchestrator));

    // 중단된 응답은 미확인: the CLI is still there, the service is not.
    let during = capability_report(&probe(Some(installed), None), &ORC_ACTION);
    assert!(!during.enabled_for(Consumer::Orchestrator));
    assert_eq!(during.support_for(Consumer::Orchestrator), Support::Unknown);
    assert_eq!(during.observed_generation, None);

    // Reconnected: a new generation is a different server, so the caller can
    // see that the earlier verdict does not carry over.
    let after = capability_report(
        &probe(Some(installed), Some(meta(installed, 8, &verbs))),
        &ORC_ACTION,
    );
    assert_eq!(after.observed_generation, Some(8));
    assert_ne!(after.observed_generation, before.observed_generation);
    assert!(after.enabled_for(Consumer::Orchestrator));
}

// ===========================================================================
// contract — D05 strict execution needs a matching claimant (not just a
// supplied one). `patch_legacy` is unaffected throughout.
// ===========================================================================

/// D05 claiming-session invariant: omitting the proof must not be a way around
/// it. Strict `claimed -> executing` with NO `owner` is refused, and the
/// refusal is atomic — the message and result travelling with it are dropped.
#[test]
fn contract_d05_strict_execution_without_a_proof_is_refused_atomically() {
    let (mut store, id) = reach(HandoffStatus::Claimed);

    let rejected = store
        .patch(
            &id,
            PatchRequest::status("executing")
                .and_message(Message::with_id("step-1", "msg-1"))
                .and_result("done"),
        )
        .expect_err("an unproven caller must not start a claimed handoff");
    assert_eq!(rejected.http, legacy::HTTP_CONFLICT);
    assert_eq!(rejected.claimed_by.as_deref(), Some(OWNER));

    let record = store.get(&id).expect("record");
    assert_eq!(record.status, HandoffStatus::Claimed);
    assert!(
        record.progress.is_empty(),
        "refusal must not record progress"
    );
    assert_eq!(record.result, None, "refusal must not record a result");
}

/// A legacy status-only claim confers no ownership
/// (`PATCH_CONFERS_OWNERSHIP = false`), so the record reaches `claimed` with
/// `claimed_by` null. A strict transition out of that state is unproven by
/// construction and must be refused for every caller — supplying an `owner`
/// cannot match a claimant that does not exist.
#[test]
fn contract_d05_strict_cannot_execute_a_legacy_status_only_claim() {
    let mut store = HandoffStore::new();
    let id = store.create(synthesis()).expect("created");

    store
        .patch_legacy(&id, PatchRequest::status("claimed"))
        .expect("legacy keeps the measured pending -> claimed");
    let record = store.get(&id).expect("record");
    assert_eq!(record.claimed_by, None);
    assert_eq!(record.claimed_by.is_some(), legacy::PATCH_CONFERS_OWNERSHIP);

    for req in [
        PatchRequest::status("executing"),
        PatchRequest::status("executing").by(OWNER),
        PatchRequest::status("failed").by(OTHER),
    ] {
        let rejected = store
            .patch(&id, req)
            .expect_err("an unclaimed record has no session to prove");
        assert_eq!(rejected.http, legacy::HTTP_CONFLICT);
        assert_eq!(rejected.claimed_by, None);
    }
    assert_eq!(
        store.get(&id).expect("record").status,
        HandoffStatus::Claimed
    );
}

/// D05-N strict happy path: the claiming session drives the whole lifecycle
/// with its proof, progress and result are recorded, and a terminal record
/// still refuses a further transition (400, not 409 — the proof is fine, the
/// transition is not, so the invalid-transition check keeps its place).
#[test]
fn contract_d05n_strict_claimant_completes_the_lifecycle() {
    let (mut store, id) = reach(HandoffStatus::Claimed);

    assert_eq!(
        store
            .patch(
                &id,
                PatchRequest::status("executing")
                    .by(OWNER)
                    .and_message(Message::with_id("step-1", "msg-1"))
            )
            .expect("the claimant may start"),
        HandoffStatus::Executing
    );
    assert_eq!(
        store
            .patch(
                &id,
                PatchRequest::status("completed").by(OWNER).and_result("ok")
            )
            .expect("the claimant may finish"),
        HandoffStatus::Completed
    );

    let record = store.get(&id).expect("record");
    assert_eq!(record.progress.len(), 1);
    assert_eq!(record.result.as_deref(), Some("ok"));

    let rejected = store
        .patch(&id, PatchRequest::status("executing").by(OWNER))
        .expect_err("completed is terminal");
    assert_eq!(rejected.http, legacy::HTTP_BAD_REQUEST);
}
