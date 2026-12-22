//! U19 (E05) — the storage-protection verdict.
//!
//! `E.md:83` asks one question: given a profile's **declared** protection
//! state, its existing format, whether a key is available, a stated local
//! plaintext choice and the target that choice is about, which of the
//! protection states holds, and may a new default be published?
//!
//! What this module is not: it never opens a profile, a key, a keychain item
//! or any store, and it holds no path. Every fact arrives already observed,
//! and a fact nobody looked up stays unobserved rather than becoming an
//! absent one (`downgrade_plan.rs`'s rule). It echoes no body and no name —
//! `isolation_op.rs`'s no-echo rule and `A.md:141` — so its answer is words
//! this module itself owns and nothing the caller handed it.
//!
//! Two failures the spec insists are different (`E.md:93`): a key that is
//! absent and a write that failed. Neither may turn into a plaintext success,
//! and an existing encrypted original is never replaced (`E.md:85`). The
//! plaintext option itself is held as a proposal upstream (`E.md:81`, the
//! #1382 pause): this module implements the **verdict** only, and publishes,
//! converts and writes nothing.

#![forbid(unsafe_code)]

// ---------------------------------------------------------------- the names
//
// Every public word of this unit is **provisional** (the user decides public
// names before any release) and therefore lives here, once. Nothing else in
// the unit spells one of these strings.

/// The op name at the engine boundary. **Provisional.**
pub const OP_NAME: &str = "storage-protection";

/// The refusal namespace. **Provisional**, with every refusal below.
pub const REFUSAL_NAMESPACE: &str = "storage_protection";

pub const PAYLOAD_MUST_BE_OBJECT: &str = "storage_protection/payload_must_be_object";
pub const CHOICE_WITHOUT_CONSENT: &str = "storage_protection/choice_without_consent";
pub const SCOPE_IS_REMOTE: &str = "storage_protection/scope_is_remote";
pub const KEY_ABSENT: &str = "storage_protection/key_absent";
pub const WRITE_FAILED: &str = "storage_protection/write_failed";
/// A fact that is present but malformed. The boundary's own refusal, named
/// here with the rest so no word of this unit is spelled anywhere else.
pub const INVALID_OBSERVED: &str = "storage_protection/invalid_observed";
/// The sixth refusal, **provisional and additive**: the spec's case 4 (an
/// existing encrypted format plus a plaintext choice) is refused for a reason
/// none of the five named refusals states, and naming it as one of them would
/// misreport it. Recorded as an open interface question in `U19.md`.
pub const WOULD_REPLACE_ENCRYPTED: &str = "storage_protection/would_replace_encrypted";

/// Refusals this unit can answer with, for the boundary and for review.
pub const REFUSALS: &[&str] = &[
    PAYLOAD_MUST_BE_OBJECT,
    CHOICE_WITHOUT_CONSENT,
    SCOPE_IS_REMOTE,
    KEY_ABSENT,
    WRITE_FAILED,
    INVALID_OBSERVED,
    WOULD_REPLACE_ENCRYPTED,
];

// ------------------------------------------------------------------- facts

/// A declared fact, with "nobody looked" kept apart from what was seen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Observed<T> {
    Present(T),
    NotObserved,
}

impl<T> Observed<T> {
    pub fn present(&self) -> Option<&T> {
        match self {
            Observed::Present(value) => Some(value),
            Observed::NotObserved => None,
        }
    }

    pub fn looked(&self) -> bool {
        matches!(self, Observed::Present(_))
    }
}

/// What the profile's marking *says* its protection is. Never inferred from a
/// file's contents: this unit reads none.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Declared {
    Encrypted,
    /// Stored as plaintext — including `ProfileFormat`'s version-2
    /// plaintext-fallback marking, which `fallback_marked` below keeps apart
    /// from a deliberate choice.
    Plaintext,
    Unconfigured,
}

/// The declared protection, plus whether the last write of it failed. The
/// write outcome rides with the protection because it is a fact about the
/// same store attempt, and it is kept separate from key availability on
/// purpose (`E.md:93`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Protection {
    pub declared: Declared,
    pub write_failed: bool,
}

/// The format already on disk, as declared. `plaintext_fallback` is
/// `ProfileFormat.ts` 145-181's version-2 marking and is a *fact about the
/// existing record*, not a choice anybody made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExistingFormat {
    pub version: u64,
    pub plaintext_fallback: bool,
}

/// Whether a key is usable. Declared by whoever looked; this unit opens no
/// keychain and generates nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyAvailability {
    pub available: bool,
}

/// What became of a stated plaintext choice. A cancel is not the absence of a
/// choice: it is a choice that was withdrawn after a candidate record, and
/// `E.md:95` says the original survives it and no key is generated next read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChoiceState {
    Chosen,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlaintextChoice {
    pub state: ChoiceState,
}

/// Where the choice applies. `E.md:87`: plaintext is bounded to a local target
/// with consent and never widens into an authority to transmit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScopeKind {
    Local,
    Remote,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TargetScope {
    pub kind: ScopeKind,
    /// Consent for *this* target. Unobserved consent is not consent, which is
    /// why it is a field of an `Observed` scope and not a default.
    pub consented: bool,
}

/// The whole input: five declared facts, each observed or not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Observation {
    pub protection: Observed<Protection>,
    pub existing_format: Observed<ExistingFormat>,
    pub key_available: Observed<KeyAvailability>,
    pub plaintext_choice: Observed<PlaintextChoice>,
    pub target_scope: Observed<TargetScope>,
}

// ----------------------------------------------------------------- verdict

/// The five protection states of `E.md:83`. `NotObserved` is the fifth and is
/// **not** `Unconfigured`: an unlooked profile is not a profile that was
/// looked at and found to have no protection configured.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    EncryptedConfirmed,
    PlaintextChosen,
    Unconfigured,
    WriteFailed,
    NotObserved,
}

impl State {
    /// The word the boundary renders. The only place these five appear.
    pub fn word(self) -> &'static str {
        match self {
            State::EncryptedConfirmed => "encrypted_confirmed",
            State::PlaintextChosen => "plaintext_chosen",
            State::Unconfigured => "unconfigured",
            State::WriteFailed => "write_failed",
            State::NotObserved => "not_observed",
        }
    }

    /// Whether a new default may be published *at all* in this state. The
    /// interface's rule, in one place: never outside the first two.
    pub fn publishable(self) -> bool {
        matches!(self, State::EncryptedConfirmed | State::PlaintextChosen)
    }
}

/// The answer. `refusal` is `Some` exactly when the boundary must refuse; the
/// state is still recorded, so a refused request still says which protection
/// state was found rather than only that it was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verdict {
    pub state: State,
    pub publish: bool,
    pub explicit_plaintext: bool,
    pub reasons: Vec<&'static str>,
    pub refusal: Option<&'static str>,
}

impl Verdict {
    /// The one constructor. `publish` is never passed in: it is derived here
    /// from the state and the refusal, so no branch below can publish on a
    /// state that may not, and no refusal can be published through.
    fn new(state: State, refusal: Option<&'static str>, reasons: Vec<&'static str>) -> Self {
        Verdict {
            state,
            publish: state.publishable() && refusal.is_none(),
            explicit_plaintext: false,
            reasons,
            refusal,
        }
    }
}

/// The verdict. Pure: no filesystem, no clock, no store, no key.
pub fn verdict(observed: &Observation) -> Verdict {
    let mut verdict = classify(observed);
    // U19-3 (reviewer FIX), and the rule my own audit stopped one arm short of.
    // **Every** arm that publishes a state needs the stored format to have been
    // read, not just the one that confirms encryption: a publish says what the
    // record on disk is to become, and the plaintext arm is the more dangerous
    // of the two, because `E.md:85`'s "the encrypted original is never
    // replaced" would otherwise rest on the declared word alone.
    //
    // Written once, here, over the classification's result rather than inside
    // an arm, so an arm added later cannot miss it: if the state is one that
    // may publish and nobody read the format, the answer is the named
    // not-observed one, which is never publishable.
    if verdict.state.publishable() && !observed.existing_format.looked() {
        verdict = Verdict::new(
            State::NotObserved,
            None,
            vec!["existing_format_not_observed"],
        );
    }
    // Case 8 (`E.md:83`). The version-2 plaintext-fallback marking of
    // `ProfileFormat.ts` 145-181 is a fact about the record that already
    // exists, not a decision; it is added to **every** answer that observed it,
    // including the refusals, and it never sets `explicit_plaintext`, which is
    // reserved for a choice somebody actually made.
    if observed
        .existing_format
        .present()
        .is_some_and(|format| format.version == 2 && format.plaintext_fallback)
    {
        verdict.reasons.push("version_2_plaintext_fallback");
    }
    verdict
}

/// Which of the five states holds, and whether it is refused.
fn classify(observed: &Observation) -> Verdict {
    let Some(protection) = observed.protection.present() else {
        // Case 7. Nobody looked, so there is nothing to classify.
        return Verdict::new(State::NotObserved, None, vec!["protection_not_observed"]);
    };
    // Case 2 (E05-X). An absent key is refused **before** any branch that
    // could answer with a protection state: the state a missing key must never
    // produce is `PlaintextChosen`, and the way it gets produced is by a
    // fallback written after the classification instead of before it.
    //
    // U19-1 (reviewer blocker). The branch used to fire only when the key was
    // observed *and* absent, so `key_available: null` fell through to the
    // confirmation below and answered `encrypted_confirmed` with
    // `publish: true` — a protection confirmed, and a new default authorised,
    // on a check nobody ran. An unobserved fact can produce neither: it
    // produces the named not-observed answer, and it is named so the caller
    // can see **which** fact was never looked at.
    let Some(key) = observed.key_available.present() else {
        return Verdict::new(State::NotObserved, None, vec!["key_not_observed"]);
    };
    if !key.available {
        return Verdict::new(State::Unconfigured, Some(KEY_ABSENT), vec!["key_absent"]);
    }
    // Case 3 (E05-X). A write that failed is a different fact from a key that
    // is missing, and it keeps its own state so the two are never reported as
    // one. Like the key check, it refuses before any state could be confirmed:
    // a store attempt that failed has confirmed nothing.
    if protection.write_failed {
        return Verdict::new(State::WriteFailed, Some(WRITE_FAILED), vec!["write_failed"]);
    }
    let chosen = matches!(
        observed.plaintext_choice.present(),
        Some(PlaintextChoice {
            state: ChoiceState::Chosen
        })
    );
    // Case 9 (E05-R). A cancel after a candidate record is not a choice and
    // not the absence of one: the candidate is dropped, the original stands as
    // it was declared, and nothing is published off the back of a withdrawn
    // decision. No key is generated here or on the next read — this module
    // generates nothing at all, and the answer says so rather than leaving it
    // to be assumed.
    if matches!(
        observed.plaintext_choice.present(),
        Some(PlaintextChoice {
            state: ChoiceState::Cancelled
        })
    ) {
        let state = match protection.declared {
            Declared::Encrypted => State::EncryptedConfirmed,
            Declared::Plaintext | Declared::Unconfigured => State::Unconfigured,
        };
        let mut verdict = Verdict::new(
            state,
            None,
            vec!["choice_cancelled", "original_preserved", "no_key_generated"],
        );
        verdict.publish = false;
        return verdict;
    }

    // Case 6 (`E.md:87`). A plaintext choice about a remote destination is
    // refused before consent is weighed at all. Consent to keep something in
    // the clear *locally* is not permission to send it anywhere, and the only
    // way that widening happens is by reading the consent first and the
    // destination second.
    if chosen
        && observed
            .target_scope
            .present()
            .is_some_and(|scope| scope.kind == ScopeKind::Remote)
    {
        return Verdict::new(
            State::Unconfigured,
            Some(SCOPE_IS_REMOTE),
            vec!["scope_is_remote"],
        );
    }
    match protection.declared {
        // Case 4 (`E.md:85`). A plaintext choice over an encrypted original is
        // refused whatever the consent says: the original is not the user's to
        // overwrite through this verdict, and the spec's sentence is about the
        // replacement, not about who asked for it.
        Declared::Encrypted if chosen => Verdict::new(
            State::Unconfigured,
            Some(WOULD_REPLACE_ENCRYPTED),
            vec!["encrypted_original_preserved"],
        ),
        Declared::Encrypted => Verdict::new(
            State::EncryptedConfirmed,
            None,
            vec!["protection_encrypted"],
        ),
        // Case 5 (E05-B). With no encrypted original in the way, consent for
        // *this* target is the whole question. Unobserved consent is not
        // consent: `TargetScope` must have been observed and must say so.
        Declared::Plaintext | Declared::Unconfigured if chosen => {
            let consented = observed
                .target_scope
                .present()
                .is_some_and(|scope| scope.consented);
            if !consented {
                return Verdict::new(
                    State::Unconfigured,
                    Some(CHOICE_WITHOUT_CONSENT),
                    vec!["choice_without_consent"],
                );
            }
            let mut verdict = Verdict::new(
                State::PlaintextChosen,
                None,
                vec!["plaintext_chosen_locally"],
            );
            // The only place this is ever true: an explicit state is shown for
            // a consented target and nowhere else.
            verdict.explicit_plaintext = true;
            verdict
        }
        Declared::Plaintext | Declared::Unconfigured => {
            Verdict::new(State::Unconfigured, None, vec!["protection_unconfigured"])
        }
    }
}
