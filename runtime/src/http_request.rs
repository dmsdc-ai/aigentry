//! U21/B07 — the verdict over an HTTP request's facts.
//!
//! **Pure, and there is no listener in this tree.** This module opens no
//! socket, binds nothing and reads no network: it is given the facts an
//! adapter says it observed about one request and answers whether that request
//! may be admitted, how far the validation got, and whether it reaches the
//! single writer. Whether any real server behaves this way is not decided
//! here — `listener_observed: false` is answered as a named gap rather than
//! hidden (`journeys1.tsv:84`).
//!
//! The order is `B.md:121`: 접속 경계 확인 → 경로·출처·형식 검증 → 권한 →
//! 읽기 또는 유일한 writer 호출. A request failing two steps reports the
//! earlier one, and **no refused request ever reaches the writer**
//! (`B.md:123`).
//!
//! What a change may *do* once admitted stays with [`crate::records`] (C02):
//! this module decides **admission** only, and hands an admitted change on.
//!
//! Every public name here is **provisional** (`PROVISIONAL_OP`, the refusal
//! names, the outcome words) and is declared in this one place; the JSON
//! boundary in [`crate::http_request_op`] renders these and invents none.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;

/// The op name this verdict answers under. **Provisional**: a public name is
/// the user's decision before any release.
pub const PROVISIONAL_OP: &str = "http-request";

/// The header that carries a change's id. **Provisional**.
pub const CHANGE_HEADER: &str = "x-aigentry-change";

/// The methods the bound local surface takes. **Provisional**.
pub const ALLOWED_METHODS: &[&str] = &["GET", "POST"];

/// The paths the bound local surface takes, with the methods each takes and
/// whether that path carries a change. **Provisional**, and the one place the
/// set is written.
pub const ALLOWED_PATHS: &[(&str, &[&str], bool)] = &[
    ("/api/state", &["GET"], false),
    ("/api/terminal", &["GET"], false),
    ("/api/change", &["POST"], true),
];

/// The hosts a loopback binding answers for. **Provisional**.
pub const LOOPBACK_HOSTS: &[&str] = &["127.0.0.1", "localhost", "[::1]"];

// ------------------------------------------------------------------- facts

/// What the adapter says it observed about one request.
#[derive(Debug, Clone, Default)]
pub struct Observed {
    pub method: String,
    pub authority: String,
    pub origin: String,
    pub headers: BTreeMap<String, String>,
    pub path: String,
    pub body_shape: String,
}

/// A previously published change, as the caller that holds the store reports
/// it. Without such a fact a pure kernel cannot tell a re-send from a new
/// change, so the facts are supplied, never looked up here. **Provisional.**
#[derive(Debug, Clone)]
pub struct Published {
    pub change_id: String,
    pub body_digest: String,
    pub base: String,
    pub slot: u64,
}

/// The change this request binds to, and the published changes it meets.
#[derive(Debug, Clone, Default)]
pub struct Binding {
    pub change_id: Option<String>,
    pub base: Option<String>,
    pub body_digest: Option<String>,
    /// The published changes the caller **looked at**. `Some(vec![])` is
    /// "listed, none there"; `None` is **not observed**, and a re-send nobody
    /// looked for can never be admitted as a first write (U21-1, same shape).
    pub published: Option<Vec<Published>>,
    /// The revision the store is actually at, when the caller states it; a
    /// `base` behind it is stale. **Provisional.**
    pub head: Option<String>,
}

/// What the process that called `listen` can **prove** about this connection,
/// holding the listening socket and the store lease (U21b).
///
/// None of it is a caller claim: the generation is minted by `writer.rs`'s
/// lease, not by the request, and the two addresses come from the accepted
/// socket rather than from `Host:` or `Origin:`, which the caller writes.
#[derive(Debug, Clone, Default)]
pub struct ListenerBinding {
    /// The lease generation this connection was accepted under.
    pub lease_generation: u64,
    /// The local address of the accepted socket.
    pub local_addr: String,
    /// The peer address of the accepted socket — a socket fact, not a header.
    pub accepted_peer_addr: String,
}

/// One request's facts.
///
/// **`authorised` is deliberately absent** (U21b, `kernelreview3` U21-5): a
/// boolean the caller sets cannot be an authority, and deleting it is the only
/// way to stop it reading as one. A request that states it is refused by
/// [`Refusal::AuthorisationInRequest`] before anything else is looked at.
#[derive(Debug, Clone, Default)]
pub struct Request {
    pub observed: Observed,
    pub binding: Binding,
    /// The listener binding the adapter proved. `None` is the honest state of
    /// this tree: nothing here called `listen`.
    pub listener: Option<ListenerBinding>,
    /// The generation the adapter holds **now**, read from its own lease at
    /// verdict time. `None` means it did not look.
    pub held_lease_generation: Option<u64>,
    /// The address this adapter itself bound. A connection accepted on another
    /// service's address is not this surface's (U21-4's second trigger).
    pub bound_local_addr: String,
    /// Whether the connection dropped after dispatch. An admitted change is
    /// never retracted for it (`B.md:121`).
    pub disconnected_after_dispatch: bool,
}

// ----------------------------------------------------------------- verdict

/// How far the validation got. The words are `B.md:121`'s four steps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    ConnectionBoundary,
    PathOriginFormat,
    Authority,
    Dispatched,
}

impl Step {
    /// **Provisional** wire words, written once.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Step::ConnectionBoundary => "connection_boundary",
            Step::PathOriginFormat => "path_origin_format",
            Step::Authority => "authority",
            Step::Dispatched => "dispatched",
        }
    }
}

/// The refusal set U21 owns. U9 cites these names; it does not restate them.
/// Each is a bare name: **no header value, token, id or body ever joins it**
/// (`A.md:141`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    HostNotAllowed,
    OriginNotAllowed,
    MethodNotAllowed,
    ChangeHeaderInvalid,
    PathUnknown,
    BodyShapeInvalid,
    Unauthorised,
    NoListenerObserved,
    PayloadMustBeObject,
    /// **U21-1.** The store head was never read, so a stated `base` was
    /// compared against nothing. Not a refusal of the request — a named gap on
    /// a change that is kept rather than written as fresh.
    HeadNotObserved,
    /// The counterpart at the other end: a change that states no base at all,
    /// whatever the store holds. An empty store is not a base that was compared.
    BaseNotStated,
    /// The published changes were never listed, so a re-send could not be
    /// looked for. Same shape as [`Refusal::HeadNotObserved`].
    PublishedNotObserved,
    /// **U21b.** The request stated its own authorisation. Refused before any
    /// other check: the field is not an input this kernel accepts.
    AuthorisationInRequest,
    /// The connection was accepted under a lease generation the adapter no
    /// longer holds. A stale or invented generation is not a current one.
    BindingGenerationStale,
    /// The accepted peer address is not loopback — whatever `Host:` says.
    /// U21-4's hole, closed with the socket instead of the header.
    PeerNotLoopback,
    /// The connection was accepted on an address this adapter did not bind:
    /// another local service's surface, not ours (U21-4's second trigger).
    LocalAddrNotThisBinding,
}

impl Refusal {
    /// The one place a refusal name is written. **Provisional.**
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Refusal::HostNotAllowed => "http_request/host_not_allowed",
            Refusal::OriginNotAllowed => "http_request/origin_not_allowed",
            Refusal::MethodNotAllowed => "http_request/method_not_allowed",
            Refusal::ChangeHeaderInvalid => "http_request/change_header_invalid",
            Refusal::PathUnknown => "http_request/path_unknown",
            Refusal::BodyShapeInvalid => "http_request/body_shape_invalid",
            Refusal::Unauthorised => "http_request/unauthorised",
            Refusal::NoListenerObserved => "http_request/no_listener_observed",
            Refusal::PayloadMustBeObject => "http_request/payload_must_be_object",
            Refusal::HeadNotObserved => "http_request/head_not_observed",
            Refusal::BaseNotStated => "http_request/base_not_stated",
            Refusal::PublishedNotObserved => "http_request/published_not_observed",
            Refusal::AuthorisationInRequest => "http_request/authorisation_in_request",
            Refusal::BindingGenerationStale => "http_request/binding_generation_stale",
            Refusal::PeerNotLoopback => "http_request/peer_not_loopback",
            Refusal::LocalAddrNotThisBinding => "http_request/local_addr_not_this_binding",
        }
    }
}

/// What became of the request. `Duplicate` and `ReplayConflict` are the two
/// different answers B07-B demands; neither is a refusal of the request's
/// facts. **Provisional** words.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Admitted,
    Duplicate,
    ConflictPreserved,
    ReplayConflict,
    Refused,
    /// Not an admission and not a refusal of the request: the gap is named.
    Gap,
}

impl Outcome {
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Outcome::Admitted => "admitted",
            Outcome::Duplicate => "duplicate",
            Outcome::ConflictPreserved => "conflict_preserved",
            Outcome::ReplayConflict => "replay_conflict",
            Outcome::Refused => "refused",
            Outcome::Gap => "gap",
        }
    }
}

/// The answer.
///
/// **`would_reach_writer`, not `reaches_writer`** (U21b): the strongest honest
/// answer this kernel can give is that the request is *of a kind* that would
/// reach the writer — a classification, never an admission to it. The
/// admission is performed by the holder of the lease, in the adapter, after
/// this verdict. Every answer therefore carries
/// `admission_is_not_authority: true` at the boundary, so no reader has to
/// infer it.
///
/// `would_reach_writer` is `false` for every refusal, for every gap and for a
/// re-send (a duplicate publishes nothing a second time).
#[derive(Debug, Clone)]
pub struct Verdict {
    pub outcome: Outcome,
    pub admitted: bool,
    pub step_reached: Step,
    /// `None` only for the gap: no status was produced because no listener
    /// was observed to produce one.
    pub status: Option<u16>,
    pub would_reach_writer: bool,
    pub duplicate_of: Option<u64>,
    /// A change kept as an unresolved conflict rather than written over.
    pub conflict_retained: bool,
    /// An admitted change is never retracted by a disconnect (`B.md:121`).
    pub retracts_change: bool,
    pub reasons: Vec<Refusal>,
}

/// A refusal at the step it was reached at. No refusal reaches the writer.
fn refuse(step: Step, status: u16, reason: Refusal) -> Verdict {
    Verdict {
        outcome: Outcome::Refused,
        admitted: false,
        step_reached: step,
        status: Some(status),
        would_reach_writer: false,
        duplicate_of: None,
        conflict_retained: false,
        retracts_change: false,
        reasons: vec![reason],
    }
}

/// A named gap: not an admission, and not a refusal of the request's facts.
/// It carries **no status** — nothing was there to produce one.
fn gap(reason: Refusal) -> Verdict {
    Verdict {
        outcome: Outcome::Gap,
        admitted: false,
        step_reached: Step::ConnectionBoundary,
        status: None,
        would_reach_writer: false,
        duplicate_of: None,
        conflict_retained: false,
        retracts_change: false,
        reasons: vec![reason],
    }
}

/// The host part of an authority, without its port. `[::1]:4100` keeps its
/// brackets; `127.0.0.1:4100` loses the port.
fn host_of(authority: &str) -> &str {
    if let Some(rest) = authority.strip_prefix('[') {
        return rest.split_once(']').map_or(authority, |(host, _)| host);
    }
    authority.split(':').next().unwrap_or(authority)
}

/// Whether an authority names the loopback binding. An absent authority is not
/// one (`handler.test.mjs:324`: no Host is an error, not a default).
fn authority_bound(authority: &str) -> bool {
    if authority.is_empty() {
        return false;
    }
    let host = host_of(authority);
    LOOPBACK_HOSTS
        .iter()
        .any(|allowed| allowed.trim_matches(|c| c == '[' || c == ']') == host || *allowed == host)
}

/// The same-origin gate: an origin must be `http(s)://<the same authority>`.
/// Any other stated origin is cross-site (`HTTP.md:94`).
fn origin_same(origin: &str, authority: &str) -> bool {
    let Some(rest) = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))
    else {
        return false;
    };
    rest == authority
}

/// Whether a socket address is loopback. Applied to the **accepted peer**, so
/// no header takes part: an empty or unparsable address is not loopback, since
/// only an address that was read can say where a peer is.
fn is_loopback_addr(addr: &str) -> bool {
    if addr.is_empty() {
        return false;
    }
    let host = host_of(addr);
    host == "127.0.0.1"
        || host == "::1"
        || host == "[::1]"
        || host == "localhost"
        || host.strip_prefix("127.").is_some_and(|rest| {
            // The whole 127.0.0.0/8 block, as the kernel's own check, not a
            // caller's word for it.
            rest.split('.').count() == 3 && rest.split('.').all(|part| part.parse::<u8>().is_ok())
        })
}

/// The path's entry, when the path is one this surface takes.
fn path_entry(path: &str) -> Option<&'static (&'static str, &'static [&'static str], bool)> {
    ALLOWED_PATHS.iter().find(|(known, _, _)| *known == path)
}

/// The verdict over one request.
#[must_use]
pub fn decide(request: &Request) -> Verdict {
    let observed = &request.observed;

    // Before any step: with no listener binding, nothing called `listen`, so
    // no request was observed either. The gap is named, and it is neither an
    // admission nor a refusal of this request's facts — there is no listener
    // in this tree (`journeys1.tsv:84`), and no status, because nothing
    // produced one.
    let Some(listener) = request.listener.as_ref() else {
        return gap(Refusal::NoListenerObserved);
    };

    // Step 1, 접속 경계 — the facts the adapter **proved**, before any the
    // caller wrote. These come first because a header cannot overrule a
    // socket, and because a verdict reached under a lease the adapter no
    // longer holds is a verdict about somebody else's store.
    //
    // The generation it holds now. Not looked for is not "still mine".
    if request.held_lease_generation != Some(listener.lease_generation) {
        return refuse(
            Step::ConnectionBoundary,
            409,
            Refusal::BindingGenerationStale,
        );
    }
    // The peer, from the accepted socket. `Host:` has no vote here.
    if !is_loopback_addr(&listener.accepted_peer_addr) {
        return refuse(Step::ConnectionBoundary, 403, Refusal::PeerNotLoopback);
    }
    // The address this adapter itself bound. Once a second local service can
    // exist, "a loopback host" stops meaning "my surface".
    if request.bound_local_addr.is_empty() || listener.local_addr != request.bound_local_addr {
        return refuse(
            Step::ConnectionBoundary,
            403,
            Refusal::LocalAddrNotThisBinding,
        );
    }

    // Step 1 continued, the authority the connection claims. A stated foreign
    // authority is 421, an absent one 400; one refusal name, two statuses.
    if !authority_bound(&observed.authority) {
        let status = if observed.authority.is_empty() {
            400
        } else {
            421
        };
        return refuse(Step::ConnectionBoundary, status, Refusal::HostNotAllowed);
    }

    // Step 2, 경로·출처·형식.
    if !origin_same(&observed.origin, &observed.authority) {
        return refuse(Step::PathOriginFormat, 403, Refusal::OriginNotAllowed);
    }
    let Some((_, methods, carries_change)) = path_entry(&observed.path) else {
        return refuse(Step::PathOriginFormat, 404, Refusal::PathUnknown);
    };
    if !ALLOWED_METHODS.contains(&observed.method.as_str())
        || !methods.contains(&observed.method.as_str())
    {
        return refuse(Step::PathOriginFormat, 405, Refusal::MethodNotAllowed);
    }
    if *carries_change {
        let header = observed.headers.get(CHANGE_HEADER);
        let stated = header.map_or("", String::as_str);
        if stated.is_empty() || Some(stated) != request.binding.change_id.as_deref() {
            return refuse(Step::PathOriginFormat, 400, Refusal::ChangeHeaderInvalid);
        }
        if observed.body_shape != "change" {
            return refuse(Step::PathOriginFormat, 400, Refusal::BodyShapeInvalid);
        }
    }

    // Step 3, 권한 — **not decided here, by design** (U21b). This kernel cannot
    // come to know whether the user behind a loopback connection is
    // authorised: nothing on the connection carries it, and a boolean the
    // caller sets is not an authority. So `Step::Authority` is never *reached
    // as a refusal* by this kernel and [`Refusal::Unauthorised`] is
    // unreachable from here — the name is kept because U9 cites it and because
    // the holder of the lease, which does decide this, answers under it.
    //
    // Step 4, 읽기 또는 유일한 writer 호출 — a classification, not a call. No
    // request reaches the writer through this kernel; the lease holder
    // performs that after this verdict (`B.md:123`: 무권한 요청은 변경 함수에
    // 도달하지 않는다 — here, *nothing* reaches it, which is stronger).
    dispatched(request, *carries_change)
}

/// The admitted request, against what is already published. A re-send is one
/// record and one slot (B07-N); the same id with different content is a replay
/// conflict and a stale base keeps the change as an unresolved conflict —
/// **two different answers** (B07-B). Only a request that `carries_change` owes
/// a base.
fn dispatched(request: &Request, carries_change: bool) -> Verdict {
    let binding = &request.binding;
    let mut verdict = Verdict {
        outcome: Outcome::Admitted,
        admitted: true,
        step_reached: Step::Dispatched,
        status: Some(200),
        would_reach_writer: true,
        duplicate_of: None,
        conflict_retained: false,
        retracts_change: false,
        reasons: Vec::new(),
    };
    // The store was never listed: a re-send could not be looked for, so this
    // cannot be admitted as a first write (U21-1, same shape).
    let Some(published) = binding.published.as_deref() else {
        return preserved_with_gap(verdict, Refusal::PublishedNotObserved);
    };
    if let Some(change_id) = binding.change_id.as_deref() {
        if let Some(prior) = published.iter().find(|prior| prior.change_id == change_id) {
            if binding.body_digest.as_deref() == Some(prior.body_digest.as_str()) {
                // One record, the same slot, a duplicate receipt. Nothing is
                // published a second time, so the writer is not reached again.
                verdict.outcome = Outcome::Duplicate;
                verdict.duplicate_of = Some(prior.slot);
                verdict.would_reach_writer = false;
                return verdict;
            }
            // The same id carrying different content.
            verdict.outcome = Outcome::ReplayConflict;
            verdict.admitted = false;
            verdict.status = Some(409);
            verdict.would_reach_writer = false;
            return verdict;
        }
    }
    // A new id, weighed against the revision the store is at. **U21-1**: an
    // unread head is not a head that matched, and a base nobody compared can
    // never be admitted as fresh — the change is kept as an unresolved
    // conflict and the gap is named. Only a base checked **against a head that
    // was read** is clean.
    match (binding.base.as_deref(), binding.head.as_deref()) {
        // Checked and current: the one clean admission.
        (Some(base), Some(head)) if base == head => verdict,
        // Checked and behind: B07-B's conflict-preservation. The change is
        // retained, so it does reach the writer.
        (Some(_), Some(_)) => {
            verdict.outcome = Outcome::ConflictPreserved;
            verdict.conflict_retained = true;
            verdict
        }
        // A base stated against a head nobody read.
        (Some(_), None) => preserved_with_gap(verdict, Refusal::HeadNotObserved),
        // No base at all. For a change that is a gap whatever the store holds:
        // an empty one was not compared with a base either. A read carries no
        // change, so against an empty store it stays clean.
        (None, _) if !carries_change && published.is_empty() => verdict,
        (None, _) => preserved_with_gap(verdict, Refusal::BaseNotStated),
    }
}

/// A change kept as an unresolved conflict because a fact was never observed.
/// It is **not** written as fresh: `would_reach_writer` is false and the gap is
/// named (U21-1).
fn preserved_with_gap(mut verdict: Verdict, reason: Refusal) -> Verdict {
    verdict.outcome = Outcome::ConflictPreserved;
    verdict.conflict_retained = true;
    verdict.would_reach_writer = false;
    verdict.reasons.push(reason);
    verdict
}
