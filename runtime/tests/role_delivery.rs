//! H06/C04 acceptance — role delivery, independent review, and what a handoff
//! must keep.
//!
//! Everything here is in-memory and synthetic: no filesystem, no service, no
//! registry, no network, no real actor or model. Identifiers are dummies.
//!
//! The first two cases are the Red: they are written against the *existing*
//! public API only and fail on the unmodified `p4j1` scheduler, because the old
//! handoff drops the former owner and keeps nothing about a late result that
//! arrives after it.

use aigentry_runtime::ownership::{
    ActorCapability, ActorId, ArtifactDigest, Attempt, Capacity, DeferReason, DeliveryError,
    IsolationProof, ModelId, Normalizer, OwnershipError, Reservation, ReservationRequest,
    ReservationState, ResourceKey, Role, Scheduler, TargetTag,
};

const WRITER_A: &str = "actor-writer-a";
const WRITER_B: &str = "actor-writer-b";
const REVIEWER_A: &str = "actor-reviewer-a";
const REVIEWER_B: &str = "actor-reviewer-b";
const MODEL: &str = "model-synthetic-1";

fn actor(name: &str) -> ActorId {
    ActorId(name.to_string())
}

fn attempt(owner: &str, seq: u64) -> Attempt {
    Attempt {
        owner: actor(owner),
        seq,
    }
}

/// A scheduler with one model allowed one live reservation.
fn scheduler() -> Scheduler {
    Scheduler::new(Normalizer::new(), Capacity::new().with_model(MODEL, 4))
}

fn request(
    task: &str,
    writer: &str,
    reviewer: &str,
    seq: u64,
    writes: &[&str],
) -> ReservationRequest {
    ReservationRequest {
        task_id: task.to_string(),
        attempt: attempt(writer, seq),
        writer: actor(writer),
        reviewer: actor(reviewer),
        model: ModelId(MODEL.to_string()),
        writes: writes.iter().map(|w| w.to_string()).collect(),
        services: Vec::new(),
        isolation: IsolationProof::Proven {
            evidence: "synthetic-isolation-token".to_string(),
        },
    }
}

// ── Red: the real old handoff behaviour ──────────────────────────────────

/// H06-R. A handoff names a new owner, and the former one disappears: the
/// scheduler's whole observable state stops mentioning the actor and the
/// attempt that held the scope a moment ago. Nothing a late result from that
/// former writer could be preserved *against* survives the transfer.
#[test]
fn a_handoff_keeps_the_former_owner_as_a_difference() {
    let mut sched = scheduler();
    let granted = sched.schedule(&[request("t-1", WRITER_A, REVIEWER_A, 1, &["work/one"])]);
    let id = granted.granted[0].id;
    assert!(
        sched.differences(id).is_empty(),
        "nothing is stale before any handoff"
    );

    sched
        .handoff(id, actor(WRITER_B), actor(REVIEWER_B), attempt(WRITER_B, 2))
        .expect("a strictly newer attempt may take over");

    // Asserted through the public result rather than derived `Debug` output: a
    // substring of `{sched:?}` would pass for the wrong reason the moment any
    // field happened to mention the actor.
    let kept = sched.differences(id);
    assert!(
        kept.iter()
            .any(|d| d.actor == actor(WRITER_A) && d.attempt == attempt(WRITER_A, 1)),
        "the handoff dropped the former owner without a trace, so a late \
         result from it cannot be preserved as a difference: {kept:?}"
    );
    assert!(
        kept.iter().all(|d| d.actor != actor(WRITER_B)),
        "the current owner is not itself a difference"
    );
}

/// H06-R, second half. The late result itself: after the handoff the former
/// writer reports in under its own obsolete attempt. It must not supersede the
/// current plan — the old code gets that right — but it must also not vanish,
/// and today the refusal leaves the scheduler byte-for-byte as it was.
#[test]
fn a_late_former_result_is_refused_and_retained() {
    let mut sched = scheduler();
    let granted = sched.schedule(&[request("t-2", WRITER_A, REVIEWER_A, 1, &["work/two"])]);
    let id = granted.granted[0].id;
    sched
        .handoff(id, actor(WRITER_B), actor(REVIEWER_B), attempt(WRITER_B, 2))
        .expect("handoff");

    let before = sched.differences(id).len();
    let late = sched.mark_started(id, &attempt(WRITER_A, 1));
    assert!(
        late.is_err(),
        "a late obsolete attempt must never take over"
    );

    let kept = sched.differences(id);
    assert!(
        kept.len() > before,
        "the late result was refused and then forgotten: nothing records that \
         a former owner reported in after the handoff"
    );
    let latest = kept.last().expect("a retained difference");
    assert_eq!(latest.actor, actor(WRITER_A), "whose late result it was");
    assert_eq!(latest.attempt, attempt(WRITER_A, 1), "under which attempt");
    assert_eq!(latest.digest, None, "a bare transition carries no artifact");
    assert!(!latest.note.is_empty(), "and why it is only a difference");
}

// ── H06 delivery, review, acceptance ─────────────────────────────────────

const DIGEST_ONE: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const DIGEST_TWO: &str = "2222222222222222222222222222222222222222222222222222222222222222";

fn digest(raw: &str) -> ArtifactDigest {
    ArtifactDigest::parse(raw).expect("a 64-hex synthetic digest")
}

/// A controller that has described every actor these cases use.
fn authorized() -> Scheduler {
    let mut sched = scheduler();
    for writer in [WRITER_A, WRITER_B] {
        sched
            .authorize(ActorCapability::writer(actor(writer), Role::Builder))
            .expect("a named actor");
    }
    for reviewer in [REVIEWER_A, REVIEWER_B] {
        sched
            .authorize(ActorCapability::reviewer(actor(reviewer), Role::Reviewer))
            .expect("a named actor");
    }
    sched
}

/// H06-N. Two separated targets are owned, delivered and confirmed entirely
/// independently; the integrator reads each artifact's own digest back with the
/// review that confirmed it.
#[test]
fn n_two_independent_targets_are_delivered_and_confirmed_separately() {
    let mut sched = authorized();
    let out = sched.schedule(&[
        request("t-a", WRITER_A, REVIEWER_A, 1, &["docs/a"]),
        request("t-b", WRITER_B, REVIEWER_B, 1, &["docs/b"]),
    ]);
    assert_eq!(out.granted.len(), 2, "separated targets do not contend");
    assert!(out.deferred.is_empty());

    for (res, who, reviewer, target, raw) in [
        (&out.granted[0], WRITER_A, REVIEWER_A, "docs/a", DIGEST_ONE),
        (&out.granted[1], WRITER_B, REVIEWER_B, "docs/b", DIGEST_TWO),
    ] {
        sched
            .deliver(res.id, &res.attempt, &actor(who), target, digest(raw))
            .expect("the current owner delivers inside its own scope");
        sched
            .review(res.id, &actor(reviewer), &digest(raw))
            .expect("an independent reviewer confirms the same digest");
        let accepted = sched.accept(res.id, &res.attempt).expect("acceptance");

        assert_eq!(
            accepted.digest.as_str(),
            raw,
            "each artifact keeps its own digest"
        );
        assert_eq!(accepted.writer, actor(who));
        assert_eq!(accepted.reviewer, actor(reviewer));
        assert!(
            sched.differences(res.id).is_empty(),
            "nothing stale on a clean run"
        );
    }
}

/// H06-X. The same actor cannot be both author and independent reviewer of one
/// artifact, however it is authorized.
#[test]
fn x_no_actor_reviews_its_own_delivery() {
    let mut sched = authorized();
    sched
        .authorize(ActorCapability {
            actor: actor(WRITER_A),
            role: Role::Builder,
            may_write: true,
            may_review: true,
        })
        .expect("even an actor permitted both");
    let out = sched.schedule(&[request("t-self", WRITER_A, REVIEWER_A, 1, &["docs/self"])]);
    let res = &out.granted[0];
    sched
        .deliver(
            res.id,
            &res.attempt,
            &actor(WRITER_A),
            "docs/self",
            digest(DIGEST_ONE),
        )
        .expect("deliver");

    assert_eq!(
        sched.review(res.id, &actor(WRITER_A), &digest(DIGEST_ONE)),
        Err(DeliveryError::ReviewerIsAuthor {
            actor: actor(WRITER_A)
        })
    );
    assert_eq!(
        sched.accept(res.id, &res.attempt),
        Err(DeliveryError::NotIndependentlyReviewed),
        "a self-review must leave the artifact unaccepted"
    );
    // The assignment itself is refused the same way at schedule time.
    let same = sched.schedule(&[request("t-same", WRITER_A, WRITER_A, 1, &["docs/other"])]);
    assert!(
        same.granted.is_empty(),
        "author-as-reviewer is not assignable"
    );
}

/// H06-X. Two actors, one target: the second is deferred, and it is never
/// permitted to deliver into a scope it does not own.
#[test]
fn x_a_conflicting_target_is_not_assigned_or_delivered_into() {
    let mut sched = authorized();
    let out = sched.schedule(&[
        request("t-first", WRITER_A, REVIEWER_A, 1, &["docs/shared"]),
        request("t-second", WRITER_B, REVIEWER_B, 1, &["docs/shared/child"]),
    ]);
    assert_eq!(out.granted.len(), 1, "a nested child is the same resource");
    assert_eq!(out.deferred.len(), 1);
    assert!(
        !out.deferred[0].resume_when.is_empty(),
        "a resume condition is named"
    );

    // And the unassigned actor cannot deliver into the held scope anyway.
    let res = &out.granted[0];
    let refused = sched.deliver(
        res.id,
        &res.attempt,
        &actor(WRITER_B),
        "docs/shared/child",
        digest(DIGEST_TWO),
    );
    assert_eq!(
        refused,
        Err(DeliveryError::NotCurrentWriter {
            held: actor(WRITER_A),
            offered: actor(WRITER_B)
        })
    );
    assert!(sched.delivery(res.id).is_none(), "nothing was recorded");
}

/// H06-X. A reviewer that confirms a different digest has not confirmed this
/// artifact, and the refusal names neither a path nor any content.
#[test]
fn x_a_review_of_a_different_digest_is_not_a_review_of_this_one() {
    let mut sched = authorized();
    let out = sched.schedule(&[request("t-dig", WRITER_A, REVIEWER_A, 1, &["docs/dig"])]);
    let res = &out.granted[0];
    sched
        .deliver(
            res.id,
            &res.attempt,
            &actor(WRITER_A),
            "docs/dig",
            digest(DIGEST_ONE),
        )
        .expect("deliver");

    let refused = sched.review(res.id, &actor(REVIEWER_A), &digest(DIGEST_TWO));
    assert_eq!(
        refused,
        Err(DeliveryError::DigestMismatch {
            delivered: digest(DIGEST_ONE),
            offered: digest(DIGEST_TWO)
        })
    );
    assert!(
        sched
            .delivery(res.id)
            .expect("still there")
            .reviews
            .is_empty(),
        "a mismatched review must not be recorded at all"
    );
    assert_eq!(
        sched.accept(res.id, &res.attempt),
        Err(DeliveryError::NotIndependentlyReviewed)
    );
    // A malformed digest never becomes a digest.
    for bad in ["", "abc", &"g".repeat(64), &"A".repeat(64), &"1".repeat(63)] {
        assert!(matches!(
            ArtifactDigest::parse(bad),
            Err(DeliveryError::MalformedDigest(_))
        ));
    }
}

/// A write target outside the owned scope is refused, and the refusal carries
/// an opaque tag rather than the location.
#[test]
fn x_an_unbound_write_target_is_refused_without_naming_it() {
    let mut sched = authorized();
    let out = sched.schedule(&[request("t-bound", WRITER_A, REVIEWER_A, 1, &["docs/bound"])]);
    let res = &out.granted[0];

    for outside in ["docs", "docs/elsewhere", "/etc/passwd", "../escape"] {
        let refused = sched.deliver(
            res.id,
            &res.attempt,
            &actor(WRITER_A),
            outside,
            digest(DIGEST_ONE),
        );
        match refused {
            Err(DeliveryError::UnboundWriteTarget { target }) => {
                assert_eq!(
                    target, None,
                    "{outside}: an unowned target carries no value at all"
                );
            }
            other => panic!("{outside} was not refused as unbound: {other:?}"),
        }
    }
    assert!(sched.delivery(res.id).is_none());
    // Owning a directory does cover a file beneath it.
    sched
        .deliver(
            res.id,
            &res.attempt,
            &actor(WRITER_A),
            "docs/bound/one.md",
            digest(DIGEST_ONE),
        )
        .expect("a child of the owned directory is inside the scope");
}

/// H06-CH. A role label is not authority: a report-only actor may not deliver
/// and may not accept, and an actor the controller never described may do
/// neither — whatever its role or model says.
#[test]
fn a_role_label_grants_nothing_and_report_only_means_report_only() {
    let mut sched = authorized();
    let analyst = actor("actor-analyst");
    sched
        .authorize(ActorCapability::report_only(analyst.clone(), Role::Analyst))
        .expect("described, and permitted nothing");
    let out = sched.schedule(&[request("t-cap", WRITER_A, REVIEWER_A, 1, &["docs/cap"])]);
    let res = &out.granted[0];

    assert_eq!(
        sched.deliver(
            res.id,
            &res.attempt,
            &analyst,
            "docs/cap",
            digest(DIGEST_ONE)
        ),
        Err(DeliveryError::NotAuthorizedToWrite {
            actor: analyst.clone(),
            role: Role::Analyst
        })
    );
    sched
        .deliver(
            res.id,
            &res.attempt,
            &actor(WRITER_A),
            "docs/cap",
            digest(DIGEST_ONE),
        )
        .expect("deliver");
    assert_eq!(
        sched.review(res.id, &analyst, &digest(DIGEST_ONE)),
        Err(DeliveryError::NotAuthorizedToReview {
            actor: analyst,
            role: Role::Analyst
        }),
        "report-only must not be able to accept another actor's work"
    );

    // An undescribed actor, and an empty identity, can do nothing either.
    let stranger = actor("actor-never-described");
    assert_eq!(
        sched.deliver(
            res.id,
            &res.attempt,
            &stranger,
            "docs/cap",
            digest(DIGEST_ONE)
        ),
        Err(DeliveryError::UnknownActor(stranger))
    );
    for empty in ["", "   "] {
        assert_eq!(
            sched.deliver(
                res.id,
                &res.attempt,
                &actor(empty),
                "docs/cap",
                digest(DIGEST_ONE)
            ),
            Err(DeliveryError::EmptyIdentity)
        );
        assert_eq!(
            sched.authorize(ActorCapability::writer(actor(empty), Role::Builder)),
            Err(DeliveryError::EmptyIdentity),
            "an empty identity cannot be authorized either"
        );
    }
}

/// A different model does not change what an actor may do: permission is held
/// against the actor, and the capability table is never consulted by model.
#[test]
fn changing_the_model_does_not_widen_what_an_actor_may_do() {
    let mut sched = scheduler();
    let builder = actor(WRITER_A);
    sched
        .authorize(ActorCapability::reviewer(actor(REVIEWER_A), Role::Reviewer))
        .expect("reviewer");

    let mut first = request("t-model", WRITER_A, REVIEWER_A, 1, &["docs/model"]);
    first.model = ModelId("model-synthetic-stronger".to_string());
    // A model with no explicit capacity is deferred, not granted (H06-B).
    let out = sched.schedule(&[first]);
    assert!(out.granted.is_empty());
    assert_eq!(out.deferred.len(), 1);

    // Under the permitted model the reservation is granted — the controller
    // has not described this writer yet, which is the documented limit — and
    // the description that arrives afterwards still grants it nothing.
    let out = sched.schedule(&[request("t-model", WRITER_A, REVIEWER_A, 1, &["docs/model"])]);
    let res = out.granted[0].clone();
    sched
        .authorize(ActorCapability::report_only(builder.clone(), Role::Builder))
        .expect("described as report-only");
    assert_eq!(
        sched.deliver(
            res.id,
            &res.attempt,
            &builder,
            "docs/model",
            digest(DIGEST_ONE)
        ),
        Err(DeliveryError::NotAuthorizedToWrite {
            actor: builder,
            role: Role::Builder
        })
    );
}

/// H06-B. When only an unqualified model is left, that task waits with a named
/// resume condition and the independent task carries on to acceptance.
#[test]
fn b_only_the_unqualified_task_waits_and_the_rest_proceeds() {
    let mut sched = authorized();
    let mut unqualified = request("t-waits", WRITER_B, REVIEWER_B, 1, &["docs/waits"]);
    unqualified.model = ModelId("model-without-capacity".to_string());
    let out = sched.schedule(&[
        unqualified,
        request("t-runs", WRITER_A, REVIEWER_A, 1, &["docs/runs"]),
    ]);

    assert_eq!(out.deferred.len(), 1, "only the unqualified task waits");
    assert_eq!(out.deferred[0].task_id, "t-waits");
    assert!(!out.deferred[0].resume_when.is_empty());
    assert_eq!(out.granted.len(), 1, "the independent task is unaffected");

    let res = &out.granted[0];
    sched
        .deliver(
            res.id,
            &res.attempt,
            &actor(WRITER_A),
            "docs/runs",
            digest(DIGEST_ONE),
        )
        .expect("deliver");
    sched
        .review(res.id, &actor(REVIEWER_A), &digest(DIGEST_ONE))
        .expect("review");
    sched
        .accept(res.id, &res.attempt)
        .expect("the ready work still completes");
}

/// H06-R, the whole shape: a delivery, a handoff, a late result from the former
/// owner, and a fresh acceptance under the new owner.
#[test]
fn r_a_late_former_result_never_supersedes_the_fresh_acceptance() {
    let mut sched = authorized();
    let out = sched.schedule(&[request("t-hand", WRITER_A, REVIEWER_A, 1, &["docs/hand"])]);
    let res = out.granted[0].clone();
    sched
        .deliver(
            res.id,
            &res.attempt,
            &actor(WRITER_A),
            "docs/hand",
            digest(DIGEST_ONE),
        )
        .expect("the first owner delivers");

    let next = Attempt {
        owner: actor(WRITER_B),
        seq: 2,
    };
    sched
        .handoff(res.id, actor(WRITER_B), actor(REVIEWER_B), next.clone())
        .expect("handoff to a strictly newer attempt");

    // The former delivery is kept, and it is no longer the current one.
    assert!(
        sched.delivery(res.id).is_none(),
        "acceptance is never inherited"
    );
    let kept = sched.differences(res.id).to_vec();
    assert!(
        kept.iter()
            .any(|d| d.digest.as_ref().map(ArtifactDigest::as_str) == Some(DIGEST_ONE)),
        "the former artifact was not retained"
    );
    assert!(kept.iter().any(|d| d.actor == actor(WRITER_A)));

    // The former owner reports in late. Refused, kept, and nothing moves.
    let late = sched.deliver(
        res.id,
        &res.attempt,
        &actor(WRITER_A),
        "docs/hand",
        digest(DIGEST_TWO),
    );
    assert!(
        matches!(late, Err(DeliveryError::StaleResult { .. })),
        "{late:?}"
    );
    assert!(
        sched.delivery(res.id).is_none(),
        "a late result delivered nothing"
    );
    assert!(
        sched.differences(res.id).len() > kept.len(),
        "the late result must be preserved as a difference"
    );

    // A late *review* from the former reviewer cannot stand in for a fresh one.
    assert_eq!(
        sched.review(res.id, &actor(REVIEWER_A), &digest(DIGEST_ONE)),
        Err(DeliveryError::NothingDelivered)
    );
    assert_eq!(
        sched.accept(res.id, &next),
        Err(DeliveryError::NothingDelivered),
        "the new owner may not inherit the former owner's proof"
    );

    // Fresh acceptance: the new owner delivers and the new reviewer confirms.
    sched
        .deliver(
            res.id,
            &next,
            &actor(WRITER_B),
            "docs/hand",
            digest(DIGEST_TWO),
        )
        .expect("the new owner delivers under its own attempt");
    sched
        .review(res.id, &actor(REVIEWER_B), &digest(DIGEST_TWO))
        .expect("the new independent reviewer confirms");
    let accepted = sched.accept(res.id, &next).expect("a fresh acceptance");

    assert_eq!(accepted.digest, digest(DIGEST_TWO));
    assert_eq!(accepted.writer, actor(WRITER_B));
    assert_eq!(accepted.attempt, next);
    assert_eq!(
        sched.accept(res.id, &next),
        Err(DeliveryError::AlreadyAccepted),
        "one acceptance is not two"
    );
    // And the differences are still there, still only differences.
    assert!(sched.differences(res.id).iter().all(|d| d.attempt != next));
}

// ── H6b Red — Fix A and Fix B, measured on the unchanged H6 tree ─────────

/// Fix A. H06-B: when only an unqualified actor remains, *that task* waits and
/// independent work continues. Today the unqualified writer keeps the scope
/// and the rival is deferred forever on a condition the holder cannot satisfy.
#[test]
fn fix_a_an_unqualified_writer_does_not_hold_a_rival_hostage() {
    let mut sched = authorized();
    let analyst = actor("actor-analyst");
    let out = sched.schedule(&[
        request(
            "task-blocked",
            "actor-analyst",
            REVIEWER_A,
            1,
            &["docs/shared"],
        ),
        request(
            "task-rival",
            WRITER_B,
            REVIEWER_B,
            1,
            &["docs/shared/child"],
        ),
    ]);
    let id = out.granted[0].id;
    assert_eq!(out.granted.len(), 1, "the nested target contends");
    assert_eq!(out.deferred[0].task_id, "task-rival");

    // The controller now describes that writer as report-only: it can never
    // deliver into the scope it is holding.
    sched
        .authorize(ActorCapability::report_only(analyst.clone(), Role::Analyst))
        .expect("described");
    assert!(
        matches!(
            sched.deliver(
                id,
                &out.granted[0].attempt,
                &analyst,
                "docs/shared",
                digest(DIGEST_ONE)
            ),
            Err(DeliveryError::NotAuthorizedToWrite { .. })
        ),
        "it can never use the scope it holds"
    );

    // Required: it is no longer a holder, so the independent work proceeds.
    let again = sched.schedule(&[request(
        "task-rival",
        WRITER_B,
        REVIEWER_B,
        2,
        &["docs/shared/child"],
    )]);
    assert_eq!(
        again.granted.len(),
        1,
        "the rival is still blocked by a holder that can never deliver: {:?}",
        again.deferred
    );
    assert!(again.deferred.is_empty());

    // The stalled task waits, with a typed reason and a resume condition the
    // controller can actually act on — and it was not released: it keeps its
    // id, its scope and its attempt.
    let waiting = sched.waiting();
    assert_eq!(waiting.len(), 1, "exactly the unqualified task waits");
    assert_eq!(waiting[0].task_id, "task-blocked");
    assert_eq!(
        waiting[0].reason,
        DeferReason::WriterNotPermitted {
            actor: analyst.clone(),
            role: Role::Analyst
        }
    );
    assert_eq!(
        waiting[0].resume_when,
        "a writer permitted to write is assigned to this task"
    );
    assert!(
        sched
            .reservations()
            .iter()
            .any(|r| r.id == id && r.writer == analyst && r.state == ReservationState::Reserved),
        "a waiting reservation is never released automatically"
    );

    // And a fresh request under that same unqualified writer waits too,
    // without taking a scope with it.
    let third = sched.schedule(&[request(
        "task-blocked-again",
        "actor-analyst",
        REVIEWER_A,
        1,
        &["docs/other"],
    )]);
    assert!(third.granted.is_empty());
    assert!(matches!(
        third.deferred[0].reason,
        DeferReason::WriterNotPermitted { .. }
    ));
}

/// Fix B. A tag must not let a reader confirm a guessed path. The oracle is
/// built only from the public delivery API — schedule a probe for a candidate,
/// deliver into it, read the tag back — exactly as a reader of any record
/// could.
fn tag_of_target(path: &str) -> String {
    let mut sched = authorized();
    let out = sched.schedule(&[request("probe", WRITER_A, REVIEWER_A, 1, &[path])]);
    let res = &out.granted[0];
    sched
        .deliver(
            res.id,
            &res.attempt,
            &actor(WRITER_A),
            path,
            digest(DIGEST_ONE),
        )
        .expect("delivered");
    sched
        .delivery(res.id)
        .expect("a delivery")
        .target
        .as_str()
        .to_string()
}

#[test]
fn fix_b_a_rendered_target_cannot_confirm_a_guessed_path() {
    let observed = tag_of_target("docs/private/plan.md");
    let candidates = [
        "docs/private/plan.md", // the guess
        "docs/private/other.md",
        "docs/public/plan.md",
        "elsewhere/plan.md",
    ];
    let confirmed = candidates
        .iter()
        .filter(|c| tag_of_target(c) == observed)
        .count();

    // Either every candidate matches (the value says nothing about which path
    // it was) or none does. Singling one out is the exposure.
    assert!(
        confirmed == 0 || confirmed == candidates.len(),
        "a rendered target confirmed {confirmed} of {} candidates, so a reader \
         can check a guess against it",
        candidates.len()
    );
}

// ── H6c Red — re-admission, on the unchanged h6b tree ────────────────────

/// Two live reservations must never both be able to deliver into overlapping
/// targets. A reservation that stopped holding (its writer was recorded
/// without write permission) and then re-qualifies must be re-admitted against
/// whoever took the scope in the meantime — by either route.
#[test]
fn fix_a2_a_requalified_writer_is_re_admitted_before_it_may_deliver() {
    for route in ["authorize", "handoff"] {
        let mut sched = authorized();
        let w1 = actor("actor-w1");
        // T1 is granted while its writer is undescribed: today's behaviour.
        let first = sched.schedule(&[request("task-1", "actor-w1", REVIEWER_A, 1, &["work/one"])]);
        let r1 = first.granted[0].clone();
        assert_eq!(first.granted.len(), 1, "{route}: T1 takes the scope");

        // Recorded report-only: T1 stops holding, so the rival is granted.
        sched
            .authorize(ActorCapability::report_only(w1.clone(), Role::Analyst))
            .expect("described");
        let second = sched.schedule(&[request("task-2", WRITER_B, REVIEWER_B, 1, &["work/one"])]);
        assert_eq!(
            second.granted.len(),
            1,
            "{route}: the rival takes the scope"
        );
        let r2 = second.granted[0].clone();

        // Now T1 becomes permitted again, by one route or the other.
        let (actor_now, attempt_now) = if route == "authorize" {
            sched
                .authorize(ActorCapability::writer(w1.clone(), Role::Builder))
                .expect("described again");
            (w1.clone(), r1.attempt.clone())
        } else {
            let next = attempt(WRITER_A, 2);
            sched
                .handoff(r1.id, actor(WRITER_A), actor(REVIEWER_A), next.clone())
                .expect("handed to a permitted writer");
            (actor(WRITER_A), next)
        };

        // The rival holds the target. T1 must be refused until it is
        // re-admitted, and the refusal must name the rival's task.
        let refused = sched.deliver(
            r1.id,
            &attempt_now,
            &actor_now,
            "work/one",
            digest(DIGEST_ONE),
        );
        assert!(
            refused.is_err(),
            "{route}: two reservations can both deliver into the same target"
        );
        match &refused {
            Err(DeliveryError::NotReadmitted {
                holder_task,
                target,
            }) => {
                assert_eq!(holder_task, &r2.task_id, "{route}: the rival is named");
                assert_eq!(
                    target.as_ref().map(TargetTag::as_str),
                    Some("scope-0"),
                    "{route}: its own scope position, never a path"
                );
            }
            other => panic!("{route}: expected a re-admission refusal, got {other:?}"),
        }

        // And it is reported as waiting, with the same typed reason and a
        // resume condition naming the rival.
        let waiting = sched.waiting();
        assert_eq!(
            waiting.len(),
            1,
            "{route}: exactly the stood-down task waits"
        );
        assert_eq!(waiting[0].task_id, "task-1");
        assert!(
            matches!(&waiting[0].reason, DeferReason::NotReadmitted { holder_task, .. }
                if holder_task == &r2.task_id),
            "{route}: {:?}",
            waiting[0].reason
        );
        assert!(
            waiting[0].resume_when.contains(&r2.task_id),
            "{route}: the resume condition names the rival: {}",
            waiting[0].resume_when
        );

        // And the rival itself is unaffected.
        sched
            .deliver(
                r2.id,
                &r2.attempt,
                &actor(WRITER_B),
                "work/one",
                digest(DIGEST_TWO),
            )
            .expect("the current holder delivers");
    }
}

// ── Wave7 B1: at most one of a set of stood-down reservations ────────────

/// Build the state the review describes: A and B both stood down over one
/// target, a permitted rival R granted over it, then R released and both
/// writers re-qualified. Returns the two stood-down reservations in the order
/// they were granted, and the rival's task id.
fn two_stood_down_over_one_target(sched: &mut Scheduler) -> (Reservation, Reservation, String) {
    let (wa, wb) = (actor("actor-wa"), actor("actor-wb"));
    // Each is granted while its writer is still undescribed, then stood down
    // by describing that writer as unable to write.
    let a = sched
        .schedule(&[request("task-a", "actor-wa", REVIEWER_A, 1, &["work/one"])])
        .granted[0]
        .clone();
    sched
        .authorize(ActorCapability::report_only(wa.clone(), Role::Analyst))
        .expect("described");
    let b = sched
        .schedule(&[request("task-b", "actor-wb", REVIEWER_B, 1, &["work/one"])])
        .granted[0]
        .clone();
    sched
        .authorize(ActorCapability::report_only(wb.clone(), Role::Analyst))
        .expect("described");
    assert!(a.id.0 < b.id.0, "A was granted before B");

    // A permitted rival takes the free target, then gives it back unstarted.
    let rival = sched
        .schedule(&[request("task-r", WRITER_B, REVIEWER_B, 1, &["work/one"])])
        .granted[0]
        .clone();
    sched
        .release_unstarted(rival.id, &rival.attempt)
        .expect("the rival is released unstarted");

    // Both writers are permitted again.
    for writer in [wa, wb] {
        sched
            .authorize(ActorCapability::writer(writer, Role::Builder))
            .expect("described again");
    }
    (a, b, rival.task_id)
}

/// Wave7 B1. When the rival releases, two stood-down reservations whose
/// writers are permitted again must not *both* get the target back: that is
/// the double-owner state H06-B forbids, reached one step later. Exactly one
/// is re-admitted, and the other is refused until that one releases.
#[test]
fn b1_at_most_one_stood_down_reservation_is_re_admitted_over_one_target() {
    let mut sched = authorized();
    let (a, b, _rival) = two_stood_down_over_one_target(&mut sched);

    // Each tries to deliver into the one target they both declared.
    let first = sched.deliver(
        a.id,
        &a.attempt,
        &actor("actor-wa"),
        "work/one",
        digest(DIGEST_ONE),
    );
    let second = sched.deliver(
        b.id,
        &b.attempt,
        &actor("actor-wb"),
        "work/one",
        digest(DIGEST_TWO),
    );
    let delivered = [first.is_ok(), second.is_ok()]
        .iter()
        .filter(|ok| **ok)
        .count();
    assert_eq!(
        delivered, 1,
        "exactly one of two stood-down reservations may deliver into the shared \
         target (A: {first:?}, B: {second:?})"
    );

    // The rule is lowest reservation id — the earliest admission — so A wins
    // and B is refused by name.
    assert!(
        first.is_ok(),
        "the earliest admitted reservation is the one re-admitted"
    );
    match &second {
        Err(DeliveryError::NotReadmitted {
            holder_task,
            target,
        }) => {
            assert_eq!(
                holder_task, &a.task_id,
                "the refusal names the one re-admitted"
            );
            assert_eq!(
                target.as_ref().map(TargetTag::as_str),
                Some("scope-0"),
                "its own scope position, never a path"
            );
        }
        other => panic!("expected a re-admission refusal for B, got {other:?}"),
    }

    // B is waiting, actionably, on A.
    let waiting = sched.waiting();
    assert_eq!(waiting.len(), 1, "exactly the unadmitted reservation waits");
    assert_eq!(waiting[0].task_id, "task-b");
    assert!(
        matches!(&waiting[0].reason, DeferReason::NotReadmitted { holder_task, .. }
            if holder_task == &a.task_id),
        "{:?}",
        waiting[0].reason
    );
    assert!(
        waiting[0].resume_when.contains(&a.task_id),
        "{}",
        waiting[0].resume_when
    );
}

/// And the order is a turn, not a permanent loss: once the one that was
/// re-admitted gives the target back, the next one takes it.
#[test]
fn b1_the_unadmitted_reservation_takes_its_turn_when_the_admitted_one_releases() {
    let mut sched = authorized();
    let (a, b, _rival) = two_stood_down_over_one_target(&mut sched);
    assert!(
        sched
            .deliver(
                b.id,
                &b.attempt,
                &actor("actor-wb"),
                "work/one",
                digest(DIGEST_TWO)
            )
            .is_err(),
        "B is not the one re-admitted"
    );
    sched
        .release_unstarted(a.id, &a.attempt)
        .expect("A is released unstarted");
    sched
        .deliver(
            b.id,
            &b.attempt,
            &actor("actor-wb"),
            "work/one",
            digest(DIGEST_TWO),
        )
        .expect("B is re-admitted in its turn");
    assert!(sched.waiting().is_empty(), "nothing is left waiting");
}

/// Wave7, second hole. `mark_started` set `Started`, and `holds_scope` is
/// unconditionally true for any state other than `Reserved`. A stood-down
/// reservation that started therefore became a holder again — blocking fresh
/// rivals — while dropping out of `waiting()`, which filters on the same
/// predicate. It could not deliver, but it could block silently and could not
/// be asked about. Starting is gated by the same re-admission rule.
#[test]
fn b1_a_stood_down_reservation_that_is_not_re_admitted_may_not_start() {
    let mut sched = authorized();
    let w1 = actor("actor-w1");
    let r1 = sched
        .schedule(&[request("task-1", "actor-w1", REVIEWER_A, 1, &["work/one"])])
        .granted[0]
        .clone();
    sched
        .authorize(ActorCapability::report_only(w1.clone(), Role::Analyst))
        .expect("described");
    let r2 = sched
        .schedule(&[request("task-2", WRITER_B, REVIEWER_B, 1, &["work/one"])])
        .granted[0]
        .clone();
    sched
        .authorize(ActorCapability::writer(w1.clone(), Role::Builder))
        .expect("described again");

    // The rival holds the target, so T1 is not re-admitted and may not start.
    let started = sched.mark_started(r1.id, &r1.attempt);
    assert!(
        started.is_err(),
        "a reservation that may not deliver may not silently become a holder by starting"
    );
    match &started {
        Err(OwnershipError::NotReadmitted { holder_task, key }) => {
            assert_eq!(holder_task, &r2.task_id, "the refusal names the holder");
            assert!(
                // own3: the fold lives on the Normalizer now, and these two
                // keys are the same resource with no fold at all.
                matches!(
                    (key, &r1.scope[0]),
                    (ResourceKey::Write(a), ResourceKey::Write(b)) if a.overlaps_exactly(b)
                ),
                "it names the overlapping key, not some other one: {key:?}"
            );
        }
        other => panic!("expected a re-admission refusal, got {other:?}"),
    }

    // It is still visible as waiting, and it still blocks nobody: a third
    // task is refused by the real holder, not by the one that tried to start.
    let waiting = sched.waiting();
    assert_eq!(
        waiting.len(),
        1,
        "the stood-down reservation vanished from waiting()"
    );
    assert_eq!(waiting[0].task_id, "task-1");
    let third = sched.schedule(&[request("task-3", WRITER_A, REVIEWER_A, 1, &["work/one"])]);
    assert!(third.granted.is_empty(), "the real holder still holds");
    assert!(
        matches!(&third.deferred[0].reason, DeferReason::ResourceHeld { holder_task, .. }
            if holder_task == &r2.task_id),
        "the third task waits on the real holder, not on the one that tried to start: {:?}",
        third.deferred[0].reason
    );

    // Once the holder is gone, starting is allowed.
    sched
        .release_unstarted(r2.id, &r2.attempt)
        .expect("the holder is released unstarted");
    sched
        .mark_started(r1.id, &r1.attempt)
        .expect("re-admitted, it may start");
}

// ── Wave11 B1: a contender blocked by a real holder is not an absence ─────

/// Does this reservation's writer get to put something into `target` right
/// now? Asked on a throwaway copy, so the answer costs the real scheduler
/// nothing — a probe, not a turn.
fn may_deliver(sched: &Scheduler, r: &Reservation, writer: &str, target: &str) -> bool {
    sched
        .clone()
        .deliver(r.id, &r.attempt, &actor(writer), target, digest(DIGEST_ONE))
        .is_ok()
}

/// Build the Wave11 B1 state: A `{x,y}` stood down, a *permitted* holder H
/// over `{x}`, and B `{y}` stood down. A is blocked by a real holder; B's only
/// lower contender is A.
fn a_holder_and_two_stood_down(sched: &mut Scheduler) -> (Reservation, Reservation, Reservation) {
    let (wa, wb) = (actor("actor-wa"), actor("actor-wb"));
    let a = sched
        .schedule(&[request(
            "task-a",
            "actor-wa",
            REVIEWER_A,
            1,
            &["work/x", "work/y"],
        )])
        .granted[0]
        .clone();
    sched
        .authorize(ActorCapability::report_only(wa.clone(), Role::Analyst))
        .expect("A stands down");
    let h = sched
        .schedule(&[request("task-h", WRITER_B, REVIEWER_B, 1, &["work/x"])])
        .granted[0]
        .clone();
    let b = sched
        .schedule(&[request("task-b", "actor-wb", REVIEWER_A, 1, &["work/y"])])
        .granted[0]
        .clone();
    sched
        .authorize(ActorCapability::report_only(wb.clone(), Role::Analyst))
        .expect("B stands down");
    for writer in [wa, wb] {
        sched
            .authorize(ActorCapability::writer(writer, Role::Builder))
            .expect("both are permitted again");
    }
    assert!(
        a.id.0 < h.id.0 && h.id.0 < b.id.0,
        "admission order A, H, B"
    );
    (a, h, b)
}

/// Wave11 B1. B is re-admitted because its only lower contender A is *skipped*
/// for being blocked by the holder H. That skip is right as far as it goes —
/// but when H releases, A asks again, finds no holder (B is still listed as
/// stood down) and no lower contender, and is re-admitted too: two live
/// reservations delivering into `work/y`.
///
/// Re-admission has to be a *record*. The moment B is answered "re-admitted" it
/// is a holder, and A's later question must see it.
#[test]
fn b1_a_re_admission_is_recorded_so_a_release_cannot_admit_a_second() {
    let mut sched = authorized();
    let (a, h, b) = a_holder_and_two_stood_down(&mut sched);

    // Step 1: H holds x. A is blocked by H; B's target y is free.
    assert!(
        !may_deliver(&sched, &a, "actor-wa", "work/y"),
        "A is blocked by the holder H"
    );
    assert!(
        may_deliver(&sched, &b, "actor-wb", "work/y"),
        "B's only lower contender is blocked, so B takes the free target"
    );

    // B takes its turn for real.
    sched
        .deliver(
            b.id,
            &b.attempt,
            &actor("actor-wb"),
            "work/y",
            digest(DIGEST_TWO),
        )
        .expect("B delivers into the target it was re-admitted over");

    // Step 2: H gives x back. This must not hand A anything over y.
    sched
        .release_unstarted(h.id, &h.attempt)
        .expect("H releases unstarted");

    let after = sched.deliver(
        a.id,
        &a.attempt,
        &actor("actor-wa"),
        "work/y",
        digest(DIGEST_ONE),
    );
    assert!(
        matches!(&after, Err(DeliveryError::NotReadmitted { holder_task, .. })
            if holder_task == &b.task_id),
        "a release by H may not re-admit A over a target B already holds, \
         got {after:?}"
    );
    assert!(
        !may_deliver(&sched, &a, "actor-wa", "work/y"),
        "and it stays refused while B holds"
    );
}

/// The same sequence read as an invariant rather than as one refusal: step by
/// step, `work/y` is never a target two reservations both have a claim on.
///
/// "Claim" is deliberately wider than "may deliver right now": a reservation
/// that *has already delivered* into the target still holds it, so a second one
/// being admitted over it is the same double-owner state even though the first
/// is no longer asking. Counting only the live permission would miss exactly
/// the handover this case is about.
#[test]
fn b1_one_target_never_admits_two_at_any_step_of_the_holder_sequence() {
    let mut sched = authorized();
    let (a, h, b) = a_holder_and_two_stood_down(&mut sched);

    // Scope positions, since a delivery is recorded against the reservation's
    // own position and never a path: A declared x then y, B declared only y.
    let claims = |s: &Scheduler, r: &Reservation, writer: &str, tag: &str| {
        may_deliver(s, r, writer, "work/y")
            || s.delivery(r.id).is_some_and(|d| d.target.as_str() == tag)
    };
    let count = |s: &Scheduler| {
        [
            claims(s, &a, "actor-wa", "scope-1"),
            claims(s, &b, "actor-wb", "scope-0"),
        ]
        .iter()
        .filter(|ok| **ok)
        .count()
    };

    assert!(count(&sched) <= 1, "after the stand-downs");
    sched
        .deliver(
            b.id,
            &b.attempt,
            &actor("actor-wb"),
            "work/y",
            digest(DIGEST_TWO),
        )
        .expect("B was the one admitted");
    assert!(count(&sched) <= 1, "after B delivered");
    sched
        .release_unstarted(h.id, &h.attempt)
        .expect("H releases");
    assert!(count(&sched) <= 1, "after the holder released");
}

// ── Wave11: a bounded exhaustive check of the whole re-admission rule ─────

/// One reservation in the exhaustive model: its own writer, its own declared
/// targets, and whether it has been admitted yet.
#[derive(Clone)]
struct Slot {
    task: String,
    writer: String,
    reviewer: String,
    targets: Vec<String>,
    res: Option<Reservation>,
    /// Whether the controller currently permits this writer to write. Tracked
    /// here because the progress property below is only claimed where every
    /// live writer is permitted — see `breach`.
    permitted: bool,
}

/// Everything a sequence can do, as the dispatch lists it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Step {
    Admit(usize),
    StandDown(usize),
    Requalify(usize),
    Release(usize),
    Start(usize),
    Deliver(usize, usize),
}

#[derive(Clone)]
struct World {
    sched: Scheduler,
    slots: Vec<Slot>,
    targets: Vec<String>,
}

impl World {
    fn new(shape: &[(&str, &[&str])], targets: &[&str]) -> World {
        // Room for every reservation plus the throwaway probe `holder_of`
        // schedules: without the spare slot the probe comes back `OverCapacity`
        // instead of naming a holder, and a perfectly sound state reads as a
        // reservation that neither holds nor waits. That was a defect in the
        // search, not in the scheduler.
        let mut sched = Scheduler::new(
            Normalizer::new(),
            Capacity::new().with_model(MODEL, shape.len() + 1),
        );
        for (i, _) in shape.iter().enumerate() {
            sched
                .authorize(ActorCapability::reviewer(
                    actor(&format!("rev-{i}")),
                    Role::Reviewer,
                ))
                .expect("a named reviewer");
            // Every writer is described before anything is admitted. An actor
            // the controller has *never* described is a separate, deliberate
            // state — such a reservation keeps holding and is deliberately not
            // listed as waiting (`unqualified`, and the H06-B doc) — and the
            // steps this search walks are stand-down and re-qualification, not
            // silence. Leaving silence in would only re-assert that documented
            // behaviour as a breach of an invariant it was never under.
            sched
                .authorize(ActorCapability::writer(
                    actor(&format!("wr-{i}")),
                    Role::Builder,
                ))
                .expect("a named writer");
        }
        let slots = shape
            .iter()
            .enumerate()
            .map(|(i, (task, ts))| Slot {
                task: (*task).to_string(),
                writer: format!("wr-{i}"),
                reviewer: format!("rev-{i}"),
                targets: ts.iter().map(|t| (*t).to_string()).collect(),
                res: None,
                permitted: true,
            })
            .collect();
        World {
            sched,
            slots,
            targets: targets.iter().map(|t| (*t).to_string()).collect(),
        }
    }

    /// Apply one step. `false` means it was not applicable and changed nothing,
    /// so the sequence is not worth continuing down that branch.
    fn apply(&mut self, step: Step) -> bool {
        match step {
            Step::Admit(i) => {
                if self.slots[i].res.is_some() {
                    return false;
                }
                let s = self.slots[i].clone();
                let refs: Vec<&str> = s.targets.iter().map(String::as_str).collect();
                let out =
                    self.sched
                        .schedule(&[request(&s.task, &s.writer, &s.reviewer, 1, &refs)]);
                match out.granted.first() {
                    Some(r) => {
                        self.slots[i].res = Some(r.clone());
                        true
                    }
                    None => false,
                }
            }
            Step::StandDown(i) => {
                let ok = self
                    .sched
                    .authorize(ActorCapability::report_only(
                        actor(&self.slots[i].writer.clone()),
                        Role::Analyst,
                    ))
                    .is_ok();
                self.slots[i].permitted = !ok;
                ok
            }
            Step::Requalify(i) => {
                let ok = self
                    .sched
                    .authorize(ActorCapability::writer(
                        actor(&self.slots[i].writer.clone()),
                        Role::Builder,
                    ))
                    .is_ok();
                self.slots[i].permitted |= ok;
                ok
            }
            Step::Release(i) => match self.slots[i].res.clone() {
                Some(r) => self.sched.release_unstarted(r.id, &r.attempt).is_ok(),
                None => false,
            },
            Step::Start(i) => match self.slots[i].res.clone() {
                Some(r) => self.sched.mark_started(r.id, &r.attempt).is_ok(),
                None => false,
            },
            Step::Deliver(i, t) => match self.slots[i].res.clone() {
                Some(r) => {
                    let target = self.targets[t].clone();
                    self.sched
                        .deliver(
                            r.id,
                            &r.attempt,
                            &actor(&self.slots[i].writer),
                            &target,
                            digest(DIGEST_ONE),
                        )
                        .is_ok()
                }
                None => false,
            },
        }
    }
}

impl World {
    /// Everything about the world a later step could depend on, as a string.
    /// Used both to prune steps that change nothing and to avoid walking the
    /// same state twice.
    fn signature(&self) -> String {
        let mut out = String::new();
        for slot in &self.slots {
            match &slot.res {
                None => out.push_str("-|"),
                Some(r) => {
                    let live = self
                        .sched
                        .reservations()
                        .iter()
                        .find(|x| x.id == r.id)
                        .map(|x| format!("{:?}", x.state))
                        .unwrap_or_else(|| "gone".to_string());
                    let delivered = self
                        .sched
                        .delivery(r.id)
                        .map(|d| d.target.as_str().to_string())
                        .unwrap_or_default();
                    let mayb: String = slot
                        .targets
                        .iter()
                        .map(|t| if self.may(slot, t) { 'y' } else { 'n' })
                        .collect();
                    out.push_str(&format!("{live}:{delivered}:{mayb}|"));
                }
            }
        }
        out
    }

    /// May this slot put something into `target` right now? Asked on a copy.
    fn may(&self, slot: &Slot, target: &str) -> bool {
        match &slot.res {
            None => false,
            Some(r) => self
                .sched
                .clone()
                .deliver(
                    r.id,
                    &r.attempt,
                    &actor(&slot.writer),
                    target,
                    digest(DIGEST_ONE),
                )
                .is_ok(),
        }
    }

    /// Who holds `target`, as a *rival* sees it: a throwaway probe
    /// reservation over that one target is either granted (nobody holds it) or
    /// deferred naming the holder. This is the scheduler's own answer to the
    /// only question that matters to anyone else, and it is not the same
    /// question as "may deliver" — a started reservation whose writer was then
    /// described report-only still holds its scope and cannot deliver into it,
    /// deliberately (see `holds_scope`).
    fn holder_of(&self, target: &str) -> Option<String> {
        let mut probe = self.sched.clone();
        probe
            .authorize(ActorCapability::writer(actor("wr-probe"), Role::Builder))
            .expect("a named probe writer");
        probe
            .authorize(ActorCapability::reviewer(
                actor("rev-probe"),
                Role::Reviewer,
            ))
            .expect("a named probe reviewer");
        let out = probe.schedule(&[request("task-probe", "wr-probe", "rev-probe", 1, &[target])]);
        out.deferred.iter().find_map(|d| match &d.reason {
            DeferReason::ResourceHeld { holder_task, .. } => Some(holder_task.clone()),
            _ => None,
        })
    }

    /// Is this slot's reservation still live — admitted, and not released?
    fn is_live(&self, slot: &Slot) -> bool {
        let Some(r) = &slot.res else { return false };
        self.sched
            .reservations()
            .iter()
            .any(|x| x.id == r.id && x.state != ReservationState::Released)
    }

    /// Has this slot already put something into `target`, and is it still live?
    /// A delivery is recorded against the reservation's own scope position, so
    /// the target is read back through that position.
    ///
    /// The liveness part matters: a reservation that delivered and was then
    /// released keeps its delivery on record as *history*, and that record is
    /// not a claim on the target — the search found this at depth 7, where a
    /// released predecessor's delivery would otherwise have been counted
    /// against a legitimate successor.
    fn delivered_into(&self, slot: &Slot, target: &str) -> bool {
        if !self.is_live(slot) {
            return false;
        }
        let Some(r) = &slot.res else { return false };
        let Some(d) = self.sched.delivery(r.id) else {
            return false;
        };
        slot.targets
            .iter()
            .position(|t| t == target)
            .is_some_and(|pos| d.target.as_str() == format!("scope-{pos}"))
    }
}

impl World {
    /// The three properties the dispatch names, checked at every state the
    /// search reaches. Returns the first breach as a sentence.
    fn breach(&self) -> Option<String> {
        // 1. No target is one that two reservations have a claim on.
        for target in &self.targets {
            let holders: Vec<&str> = self
                .slots
                .iter()
                .filter(|s| self.may(s, target) || self.delivered_into(s, target))
                .map(|s| s.task.as_str())
                .collect();
            if holders.len() > 1 {
                return Some(format!("{target} is claimed by {holders:?}"));
            }
        }

        let waiting: Vec<String> = self
            .sched
            .waiting()
            .into_iter()
            .map(|d| d.task_id)
            .collect();
        let mut anyone_can_act = false;
        let mut pending = 0usize;
        let mut all_permitted = true;
        for slot in &self.slots {
            let Some(r) = &slot.res else { continue };
            let state = self
                .sched
                .reservations()
                .iter()
                .find(|x| x.id == r.id)
                .map(|x| x.state);
            if state.is_none() || state == Some(ReservationState::Released) {
                continue;
            }
            pending += 1;
            if !slot.permitted {
                all_permitted = false;
            }
            let acting = slot.targets.iter().any(|t| self.may(slot, t))
                || self.sched.delivery(r.id).is_some();
            if acting {
                anyone_can_act = true;
            }
            // 2. Nothing is in limbo: a live reservation either holds one of
            //    its targets — as a rival would be told — or is listed as
            //    waiting on something nameable. Holding is asked through
            //    `holder_of`, not through "may deliver": the two differ for a
            //    started reservation whose writer was later described
            //    report-only, which keeps its scope on purpose.
            let holding = slot
                .targets
                .iter()
                .any(|t| self.holder_of(t).as_deref() == Some(slot.task.as_str()))
                || self.sched.delivery(r.id).is_some();
            if !holding && !waiting.contains(&slot.task) {
                return Some(format!(
                    "{} neither holds nor waits (waiting: {waiting:?})",
                    slot.task
                ));
            }
        }
        // 3. Progress: while anything is live, someone can make it.
        //
        // Claimed only where the controller currently permits every live
        // writer. Where it does not, this module deliberately makes no
        // progress on its own: a reservation that has already started keeps its
        // scope even after its writer is described report-only, and nothing is
        // ever released automatically (`holds_scope`, `release_unstarted`). The
        // wait is on the controller and is named in `waiting()`, which
        // invariant 2 above checks — so asserting progress there would be
        // asserting a policy this module does not have.
        if pending > 0 && all_permitted && !anyone_can_act {
            return Some(format!("{pending} live reservations and none can act"));
        }
        None
    }
}

/// Walk every sequence of steps up to `bound` long, checking the invariants at
/// every state reached. States already seen are not walked again — the
/// scheduler's answers depend only on its state, so re-walking one would
/// explore nothing new. Returns (sequences explored, distinct states seen).
fn explore(world: World, bound: usize) -> (usize, usize) {
    let walk = explore_counted(world, bound);
    (walk.sequences, walk.states)
}

/// What one walk saw, including what it did *not* see: `truncated` is the
/// number of states the bound cut off — states that were reached for the first
/// time and whose successors were therefore never generated. A walk with
/// `truncated == 0` has an empty frontier: every state reachable in this shape
/// was expanded, so the search is exhaustive for the shape and not merely for
/// the bound (h6g).
struct Walk {
    sequences: usize,
    states: usize,
    truncated: usize,
    deepest: usize,
}

fn explore_counted(world: World, bound: usize) -> Walk {
    let steps: Vec<Step> = (0..world.slots.len())
        .flat_map(|i| {
            let per_target: Vec<Step> = (0..world.targets.len())
                .map(|t| Step::Deliver(i, t))
                .collect();
            [
                Step::Admit(i),
                Step::StandDown(i),
                Step::Requalify(i),
                Step::Release(i),
                Step::Start(i),
            ]
            .into_iter()
            .chain(per_target)
        })
        .collect();

    let mut seen = std::collections::BTreeSet::new();
    let mut sequences = 0usize;
    let mut truncated = 0usize;
    let mut deepest = 0usize;
    let mut stack = vec![(world, Vec::<Step>::new())];
    while let Some((state, path)) = stack.pop() {
        if let Some(why) = state.breach() {
            panic!("after {path:?}: {why}");
        }
        deepest = deepest.max(path.len());
        let fresh = seen.insert(state.signature());
        if !fresh || path.len() == bound {
            // A state seen before needs no second walk; a state seen for the
            // first time at the bound is the frontier, and is counted as such.
            if fresh {
                truncated += 1;
            }
            sequences += 1;
            continue;
        }
        let before = state.signature();
        for step in &steps {
            let mut next = state.clone();
            if !next.apply(*step) || next.signature() == before {
                continue;
            }
            let mut taken = path.clone();
            taken.push(*step);
            stack.push((next, taken));
        }
        sequences += 1;
    }
    Walk {
        sequences,
        states: seen.len(),
        truncated,
        deepest,
    }
}

/// h6g — the smallest searched shape, taken to exhaustion.
///
/// Every shape above stops at a fixed bound, so each of them proves a property
/// only for sequences no longer than that. Here the bound is raised until the
/// frontier is empty: no state is reached for the first time at the bound, so
/// every state this shape can reach has been expanded and the invariants hold
/// for sequences of *any* length, not only short ones. The depth and the state
/// count at which that happens are printed as measured.
#[test]
fn h6g_the_smallest_shape_searched_until_the_frontier_is_empty() {
    let shape = || {
        World::new(
            &[
                ("task-0", &["work/x", "work/y"]),
                ("task-1", &["work/y"]),
                ("task-2", &["work/x"]),
            ],
            &["work/x", "work/y"],
        )
    };
    // Raised one step at a time from the bound the sealed case uses. The
    // ceiling is what this search can afford in a test run; if it is reached
    // with a non-empty frontier the case says so instead of claiming more.
    const CEILING: usize = 64;
    let mut last = None;
    for bound in 22..=CEILING {
        let walk = explore_counted(shape(), bound);
        println!(
            "h6g three over two: bound {bound}, {} sequences, {} states, \
             frontier {}, deepest path {}",
            walk.sequences, walk.states, walk.truncated, walk.deepest
        );
        if walk.truncated == 0 {
            println!(
                "h6g EXHAUSTIVE: the frontier empties at bound {bound}; \
                 {} distinct states, deepest path {} steps",
                walk.states, walk.deepest
            );
            assert!(
                walk.states > 100,
                "the exhausted search still has to have gone somewhere: {}",
                walk.states
            );
            return;
        }
        last = Some((bound, walk));
    }
    let (bound, walk) = last.expect("at least one bound was walked");
    panic!(
        "NOT EXHAUSTIVE: at the largest bound this run could afford ({bound}) the frontier \
         still holds {} states out of {} seen (deepest path {}); the invariants are proved \
         only for sequences of at most {bound} steps",
        walk.truncated, walk.states, walk.deepest
    );
}

/// Three reservations over two targets, with the Wave11 B1 overlap in it:
/// one reservation declares both targets, the other two declare one each.
#[test]
fn b1_exhaustive_three_reservations_over_two_targets() {
    let world = World::new(
        &[
            ("task-0", &["work/x", "work/y"]),
            ("task-1", &["work/y"]),
            ("task-2", &["work/x"]),
        ],
        &["work/x", "work/y"],
    );
    let bound = 22;
    let (sequences, states) = explore(world, bound);
    println!("three over two: bound {bound}, {sequences} sequences, {states} states");
    assert!(states > 100, "the search actually went somewhere: {states}");
}

/// Four reservations over three targets, overlapping in a chain
/// (0∩1 on y, 1∩2 on z, 3 alone on x) so that a re-admission in one pair can
/// only reach the next pair through the shared member.
#[test]
fn b1_exhaustive_four_reservations_over_three_targets() {
    let world = World::new(
        &[
            ("task-0", &["work/x", "work/y"]),
            ("task-1", &["work/y", "work/z"]),
            ("task-2", &["work/z"]),
            ("task-3", &["work/x"]),
        ],
        &["work/x", "work/y", "work/z"],
    );
    let bound = 22;
    let (sequences, states) = explore(world, bound);
    println!("four over three: bound {bound}, {sequences} sequences, {states} states");
    assert!(states > 100, "the search actually went somewhere: {states}");
}

/// Found by the search, kept as a case of its own: a reservation that has
/// **delivered** into a target still holds it even after its writer is
/// described report-only, so a rival that stood down earlier may not be
/// re-admitted over it. `holds_scope` always said so; `blocked_by_holder`
/// used to disagree.
#[test]
fn b1_a_delivery_still_holds_its_target_after_its_writer_is_stood_down() {
    let mut world = World::new(
        &[("task-0", &["work/x", "work/y"]), ("task-2", &["work/x"])],
        &["work/x", "work/y"],
    );
    for step in [
        Step::Admit(1),
        Step::StandDown(1),
        Step::Admit(0),
        Step::Deliver(0, 0),
        Step::StandDown(0),
        Step::Requalify(1),
    ] {
        assert!(world.apply(step), "{step:?} applies");
    }
    assert_eq!(
        world.breach(),
        None,
        "the live delivery keeps work/x against the re-qualified rival"
    );
    assert!(
        !world.may(&world.slots[1].clone(), "work/x"),
        "the re-qualified rival is still refused that target"
    );
}

/// And the start gate reads the same rule: two reservations that both stood
/// down over one target cannot both start over it by each skipping the other.
#[test]
fn b1_two_stood_down_rivals_cannot_both_start_over_one_target() {
    let mut world = World::new(
        &[("task-0", &["work/x", "work/y"]), ("task-3", &["work/x"])],
        &["work/x", "work/y"],
    );
    for step in [
        Step::Admit(0),
        Step::StandDown(0),
        Step::Admit(1),
        Step::StandDown(1),
    ] {
        assert!(world.apply(step), "{step:?} applies");
    }
    let started = [Step::Start(1), Step::Start(0)]
        .into_iter()
        .filter(|s| world.apply(*s))
        .count();
    assert_eq!(
        started, 1,
        "exactly one of two stood-down rivals passes the start gate"
    );
    assert_eq!(world.breach(), None, "and the invariants hold after it");
}
