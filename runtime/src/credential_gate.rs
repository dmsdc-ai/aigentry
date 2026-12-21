//! U9 — the refusal-only credential surface (E2E14 s5, s6).
//!
//! A pure classifier over request facts the **caller** supplies. It reads no
//! file, opens no socket, contacts no identity provider and writes nothing;
//! like [`crate::session_check`] it reports what the facts it was handed
//! support, and an answer from it never means anything happened.
//!
//! **There is no `permitted` state, and that is the whole design.** Nothing in
//! this tree can verify a credential: there is no listener, no provider call
//! and no account. A classifier that could answer "permitted" would be issuing
//! a permission a caller could store and replay, so the answer vocabulary has
//! exactly two states — `refused` and `not_observed` — and an unconfirmed
//! identity is **unknown, not a pass** (`journeys1.tsv:80`).
//!
//! **No value can be echoed because no value is carried.** The kernel's types
//! hold no credential value, no token, no header and no path: a credential is
//! `Credential { rejected }` and nothing else, an origin is
//! `Origin { listener, allowed }` and nothing else. So the no-echo discipline
//! of `isolation_op.rs:13-20` is a property of the data model here rather than
//! a rule the renderer has to keep (`A.md:141`).
//!
//! Strict reading, as in `downgrade_plan.rs:23-44`: an unobserved fact stays
//! unobserved. `None` means **not looked**, never "absent and therefore fine".
//!
//! Decision order, fixed and documented because two refusals can both apply:
//!   1. the surface's own listener (HTTP only) — a surface that observes no
//!      listener can honestly refuse nothing else (`journeys1.tsv:84`);
//!   2. the origin, whenever one is stated;
//!   3. the identity;
//!   4. the credential.

#![forbid(unsafe_code)]

/// The op this kernel answers under. **Provisional**: the public name is the
/// user's decision before any release, and this is the one place it is written.
pub const OP_NAME: &str = "credential-gate";

/// The caller's surface. One meaning across all four (`A.md:135`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Surface {
    Cli,
    Http,
    Mcp,
    Sdk,
}

/// A stated identity. It carries **no** name, subject or account: a caller
/// cannot state that an identity is confirmed, because nothing here could
/// check such a claim and an answer must never become a replayable permission.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Identity;

/// A stated credential, as the one fact about it that is observable without
/// presenting it: whether something already rejected it. No value, ever.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Credential {
    pub rejected: bool,
}

/// Whether a listener was actually observed on this surface. Absent is
/// `NotObserved` — "no listener was seen", never "a listener is there".
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Listener {
    NotObserved,
    Observed,
}

/// A stated origin. No host, no URL, no header value — only whether a listener
/// was observed and whether the origin matched the one that was expected.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Origin {
    pub listener: Listener,
    pub allowed: bool,
}

/// One request. Every observation is `Option`: `None` is **not looked**.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Request {
    pub surface: Surface,
    pub identity: Option<Identity>,
    pub credential: Option<Credential>,
    pub origin: Option<Origin>,
}

/// The two states. `permitted` is deliberately absent — see the module note.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Refused,
    NotObserved,
}

/// The refusal vocabulary. A missing credential and a rejected one are
/// **different names** (`credential_absent` vs `credential_rejected`), and so
/// are a disallowed origin and a surface with no listener at all.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    IdentityUnconfirmed,
    CredentialAbsent,
    CredentialRejected,
    OriginNotAllowed,
    SurfaceHasNoListener,
}

/// What the answer says about the facts themselves, so a caller can tell a
/// fact that was *looked at* from one that never was.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Fact {
    IdentityNotObserved,
    IdentityStatedNotConfirmed,
    CredentialNotObserved,
    CredentialStated,
    OriginNotObserved,
    ListenerNotObserved,
    NoVerifierInThisTree,
}

/// The answer. `refusal` is `None` only when nothing was observed at all.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Answer {
    pub state: State,
    pub refusal: Option<Refusal>,
    pub facts: Vec<Fact>,
}

impl Answer {
    /// Never true. Kept as a method so a caller that asks the question gets a
    /// straight "no" instead of inferring one from the absence of a variant.
    #[must_use]
    pub fn is_permitted(&self) -> bool {
        false
    }
}

/// Classify one request. Pure: no IO, no clock, no randomness, no state — the
/// same facts answer the same way in this process and in a fresh one.
/// The order is the module note's order, and it is fixed on purpose: more than
/// one refusal can apply to one request, and a caller must get the same name
/// every time rather than whichever check happened to run first.
#[must_use]
pub fn decide(request: &Request) -> Answer {
    let mut facts = Vec::new();

    // 1. The surface's own listener. HTTP only: the other three surfaces are
    //    in-process calls and have no listener to observe. `None` is not
    //    looked, which on HTTP is indistinguishable from no listener — and the
    //    gap is reported rather than papered over (`journeys1.tsv:84`).
    if request.surface == Surface::Http {
        let listener = request.origin.map_or(Listener::NotObserved, |o| o.listener);
        if listener == Listener::NotObserved {
            facts.push(Fact::ListenerNotObserved);
            if request.origin.is_none() {
                facts.push(Fact::OriginNotObserved);
                return refused(State::NotObserved, Refusal::SurfaceHasNoListener, facts);
            }
            return refused(State::Refused, Refusal::SurfaceHasNoListener, facts);
        }
    }

    // 2. The origin, whenever one is stated. A mismatch names no action and
    //    nothing restarts: this function returns an answer and does nothing
    //    else (E2E14 s5).
    if let Some(origin) = request.origin {
        if !origin.allowed {
            return refused(State::Refused, Refusal::OriginNotAllowed, facts);
        }
    } else {
        facts.push(Fact::OriginNotObserved);
    }

    // 3. The identity. Unobserved is unknown, not a pass; and a *stated*
    //    identity is still unconfirmed, because nothing in this tree confirms
    //    one — which is why there is no `permitted` state to fall through to.
    let Some(Identity) = request.identity else {
        facts.push(Fact::IdentityNotObserved);
        return refused(State::NotObserved, Refusal::IdentityUnconfirmed, facts);
    };
    facts.push(Fact::IdentityStatedNotConfirmed);

    // 4. The credential. Absent and rejected are different names.
    match request.credential {
        None => {
            facts.push(Fact::CredentialNotObserved);
            refused(State::Refused, Refusal::CredentialAbsent, facts)
        }
        Some(Credential { rejected: true }) => {
            facts.push(Fact::CredentialStated);
            refused(State::Refused, Refusal::CredentialRejected, facts)
        }
        Some(Credential { rejected: false }) => {
            // Stated and not already rejected — and still refused. Accepting
            // here would be this engine asserting a verification it cannot
            // perform, so the honest answer is the unconfirmed identity with
            // the reason why it stays unconfirmed.
            facts.push(Fact::CredentialStated);
            facts.push(Fact::NoVerifierInThisTree);
            refused(State::Refused, Refusal::IdentityUnconfirmed, facts)
        }
    }
}

fn refused(state: State, refusal: Refusal, mut facts: Vec<Fact>) -> Answer {
    facts.sort_unstable();
    facts.dedup();
    Answer {
        state,
        refusal: Some(refusal),
        facts,
    }
}
