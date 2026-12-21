//! U13 — the first-use proof report: issued to whom, valid how long.
//!
//! Priority (1). `policy.rs` already decides all of this; nothing reported it.
//! This kernel is a **report and nothing else**:
//!
//! - it never builds, clones, serialises or re-creates a [`Permit`] — there is
//!   no `policy` import here at all, and no answer of this module is a
//!   permission a caller could replay;
//! - it never computes a wall-clock date. `MonotonicClock` is "never a wall
//!   clock" (`policy.rs:1920-1925`), so a date derived from a deadline would be
//!   fiction. Durations only;
//! - it says the target was *stated at issuance* and never implies a verified
//!   identity: the engine never verified `target` (`policy.rs:990`);
//! - it stores nothing, so after a restart an earlier proof is [`State::Unknown`]
//!   — "유효성 불명" is a first-class answer (`C.md:137`).
//!
//! Every fact is the holder's own word, exactly as `candidate_verdict` reports
//! over checks a caller states. `None` means **not looked**, never "false" and
//! never "fresh".
//!
//! [`Permit`]: crate::policy::Permit

#![forbid(unsafe_code)]

/// The op name this unit answers to. **Provisional** — a public name is the
/// user's decision before any release — and this is the one place it is
/// written. The engine arm and the pin in `tests/op_surface.rs` are requested
/// from the engine entry owner; the generic CLI route waits on the reviewer's
/// ACCEPT.
pub const OP_NAME: &str = "proof-report";

/// The one word the answer uses for an unverified target. **Provisional**,
/// written once.
pub const TARGET_SOURCE: &str = "stated_at_issuance";

/// What the report says about validity. `Unknown` is not a failure to answer:
/// it is the answer, whenever a fact the verdict needs was not looked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Valid,
    Expired,
    Unknown,
    Spent,
    WrongEngine,
    AuthorityRebuilt,
}

impl State {
    /// The wire word. **Provisional**, written once, here.
    pub fn name(self) -> &'static str {
        match self {
            State::Valid => "valid",
            State::Expired => "expired",
            State::Unknown => "unknown",
            State::Spent => "spent",
            State::WrongEngine => "wrong_engine",
            State::AuthorityRebuilt => "authority_rebuilt",
        }
    }
}

/// A named reason, always a fact the holder stated (or did not look at).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Reason {
    /// Property 3 of `tests/permit_lifetime.rs`: a permit minted by engine A
    /// is not spendable at engine B.
    MintedByAnotherEngine,
    /// Properties 1 and 2 of the same suite: the authority the permit was
    /// issued under was withdrawn and rebuilt, or the proof was replaced.
    /// Equivalent authority rebuilt since does not revive a permit.
    AuthorityRebuilt,
    /// Single use, reported as the stated fact it is, never inferred from
    /// time (`policy.rs:1015-1016`).
    AlreadySpent,
    /// The grant was cut to the bootstrap ceiling (`policy.rs:2176`).
    ClampedToCeiling,
    /// Past `issued_at_ms + granted_ms`.
    PastDeadline,
    WithinWindow,
    // --- not looked: each one makes the answer `Unknown`, never `Valid` ---
    IssuedAtNotStated,
    GrantedNotStated,
    CeilingNotStated,
    MintedByNotStated,
    AuthorityNotStated,
    SpendNotStated,
    NowNotStated,
    /// `issued_at_ms + granted_ms` does not fit in `u64`; `probe_enforcement`
    /// refuses the same overflow (`policy.rs:2178-2180`). Nothing is reported
    /// about a deadline that cannot be computed.
    ExpiryOverflows,
}

impl Reason {
    /// The wire word. **Provisional**, written once, here.
    pub fn name(self) -> &'static str {
        match self {
            Reason::MintedByAnotherEngine => "minted_by_another_engine",
            Reason::AuthorityRebuilt => "authority_rebuilt",
            Reason::AlreadySpent => "already_spent",
            Reason::ClampedToCeiling => "clamped_to_ceiling",
            Reason::PastDeadline => "past_deadline",
            Reason::WithinWindow => "within_window",
            Reason::IssuedAtNotStated => "issued_at_not_stated",
            Reason::GrantedNotStated => "granted_not_stated",
            Reason::CeilingNotStated => "ceiling_not_stated",
            Reason::MintedByNotStated => "minted_by_not_stated",
            Reason::AuthorityNotStated => "authority_not_stated",
            Reason::SpendNotStated => "spend_not_stated",
            Reason::NowNotStated => "now_not_stated",
            Reason::ExpiryOverflows => "expiry_overflows",
        }
    }
}

/// What the holder says about the authority its proof was issued under.
/// Stated, like everything else: this kernel verifies nothing.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Authority {
    /// Still the authority the permit was issued under.
    Intact,
    /// Withdrawn and re-declared, or the proof replaced. Properties 1 and 2.
    Rebuilt,
    /// Not looked — the default, because an unlooked authority must never read
    /// as an intact one.
    #[default]
    NotStated,
}

/// The facts a holder states about one proof. Not a `Permit` and not built
/// from one: a `Permit` has no serialisation to read and is never cloned here.
///
/// `minted_by` is the engine stamped on the permit as the holder reads it;
/// `engine_id` is the engine the holder is asking about. The two differing is
/// property 3. **Both names provisional.**
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Stated {
    pub scope: Option<String>,
    pub target: Option<String>,
    pub capabilities: Vec<String>,
    pub issued_at_ms: Option<u64>,
    pub granted_ms: Option<u64>,
    pub ceiling_ms: Option<u64>,
    pub engine_id: Option<String>,
    pub minted_by: Option<String>,
    pub authority: Authority,
    pub spent: Option<bool>,
}

/// The answer. `remaining_ms` exists only while there is validity left: an
/// expired proof has **no** remaining duration, not a negative one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Report {
    pub state: State,
    pub remaining_ms: Option<u64>,
    /// The grant as it stands after the ceiling, never the asked-for value.
    pub granted_ms: Option<u64>,
    pub clamped: bool,
    pub reasons: Vec<Reason>,
}

/// Why a report cannot be made at all. Each mirrors a refusal `policy.rs`
/// already makes, under this unit's own namespace.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// `Lifetime::from_millis` rejects zero (`policy.rs:1909-1912`). Zero is
    /// not "expires immediately": it is not a lifetime.
    LifetimeMustBeNonzero,
    /// A now earlier than issuance is not a huge remainder.
    NowBeforeIssue,
    /// Which engine is being asked about is not an optional fact.
    EngineIdAbsent,
}

impl Refusal {
    /// The namespaced wire name. **Provisional**, written once, here.
    pub fn name(self) -> &'static str {
        match self {
            Refusal::LifetimeMustBeNonzero => "proof_report/lifetime_must_be_nonzero",
            Refusal::NowBeforeIssue => "proof_report/now_before_issue",
            Refusal::EngineIdAbsent => "proof_report/engine_id_absent",
        }
    }
}

/// The grant after the bootstrap ceiling, and whether the ceiling cut it.
/// `probe_enforcement` grants `lifetime.min(ceiling)` (`policy.rs:2176`), so
/// the report shows that value and never the asked-for one.
fn clamp(granted_ms: u64, ceiling_ms: u64) -> (u64, bool) {
    (granted_ms.min(ceiling_ms), granted_ms > ceiling_ms)
}

/// Report on one stated proof as of `now_ms`.
///
/// Nothing is stored and nothing is consulted: the same facts give the same
/// answer in this process and in a fresh one, and a proof from before a
/// restart — whose facts nobody can state — is [`State::Unknown`].
///
/// # Errors
/// [`Refusal`]: a zero lifetime, a `now` before issuance, or no engine named.
pub fn report(stated: &Stated, now_ms: Option<u64>) -> Result<Report, Refusal> {
    if stated.engine_id.is_none() {
        return Err(Refusal::EngineIdAbsent);
    }
    // Zero is refused before anything is reported about it, exactly as
    // `Lifetime::from_millis` refuses it — including a ceiling of zero, which
    // grants zero.
    let asked = stated.granted_ms;
    if asked == Some(0) || (asked.is_some() && stated.ceiling_ms == Some(0)) {
        return Err(Refusal::LifetimeMustBeNonzero);
    }
    if let (Some(now), Some(issued)) = (now_ms, stated.issued_at_ms) {
        if now < issued {
            return Err(Refusal::NowBeforeIssue);
        }
    }

    let (granted_ms, clamped) = match (asked, stated.ceiling_ms) {
        (Some(asked), Some(ceiling)) => {
            let (granted, clamped) = clamp(asked, ceiling);
            (Some(granted), clamped)
        }
        // A ceiling nobody looked at may have cut the grant; reporting the
        // asked-for value as the grant would overstate the validity left.
        _ => (None, false),
    };

    let mut reasons = Vec::new();
    if clamped {
        reasons.push(Reason::ClampedToCeiling);
    }
    let (state, remaining_ms) = verdict(stated, now_ms, granted_ms, &mut reasons);

    Ok(Report {
        state,
        remaining_ms,
        granted_ms,
        clamped,
        reasons,
    })
}

/// The state, and the remaining duration when there is one.
///
/// Fixed precedence, so the same facts always give the same state:
///
///   1. the permit is stamped by another engine (property 3),
///   2. the authority it was issued under was rebuilt (properties 1 and 2),
///   3. it is already spent — a stated fact, not an inference from time,
///   4. a fact the verdict needs was not looked → `unknown`,
///   5. only then does time decide between `expired` and `valid`.
///
/// Every condition that holds is named in `reasons`, whichever one won.
fn verdict(
    stated: &Stated,
    now_ms: Option<u64>,
    granted_ms: Option<u64>,
    reasons: &mut Vec<Reason>,
) -> (State, Option<u64>) {
    let mut unlooked = Vec::new();
    let mut state = None;

    match (&stated.engine_id, &stated.minted_by) {
        (Some(asking), Some(minted)) if asking != minted => {
            reasons.push(Reason::MintedByAnotherEngine);
            state = state.or(Some(State::WrongEngine));
        }
        (_, None) => unlooked.push(Reason::MintedByNotStated),
        _ => {}
    }
    match stated.authority {
        Authority::Rebuilt => {
            reasons.push(Reason::AuthorityRebuilt);
            state = state.or(Some(State::AuthorityRebuilt));
        }
        Authority::NotStated => unlooked.push(Reason::AuthorityNotStated),
        Authority::Intact => {}
    }
    match stated.spent {
        Some(true) => {
            reasons.push(Reason::AlreadySpent);
            state = state.or(Some(State::Spent));
        }
        None => unlooked.push(Reason::SpendNotStated),
        Some(false) => {}
    }
    if stated.issued_at_ms.is_none() {
        unlooked.push(Reason::IssuedAtNotStated);
    }
    if stated.granted_ms.is_none() {
        unlooked.push(Reason::GrantedNotStated);
    }
    if stated.ceiling_ms.is_none() {
        unlooked.push(Reason::CeilingNotStated);
    }
    if now_ms.is_none() {
        unlooked.push(Reason::NowNotStated);
    }

    if let Some(state) = state {
        reasons.extend(unlooked);
        return (state, None);
    }
    if !unlooked.is_empty() {
        reasons.extend(unlooked);
        return (State::Unknown, None);
    }

    // Everything needed was stated and nothing revoked it: time alone decides.
    let (Some(issued), Some(granted), Some(now)) = (stated.issued_at_ms, granted_ms, now_ms) else {
        unreachable!("every fact was stated: the unlooked list was empty");
    };
    let Some(deadline) = issued.checked_add(granted) else {
        reasons.push(Reason::ExpiryOverflows);
        return (State::Unknown, None);
    };
    if now >= deadline {
        reasons.push(Reason::PastDeadline);
        // No remaining duration at all: a negative remainder is not a report.
        return (State::Expired, None);
    }
    reasons.push(Reason::WithinWindow);
    (State::Valid, Some(deadline - now))
}
