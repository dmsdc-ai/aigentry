//! U2 — the conversion progress record (REC02 step 3).
//!
//! A conversion-shaped *caller* of [`crate::attempt_store::Journal`]. There is
//! **no new durability code here**: every record this module relies on is
//! created by the journal's existing `O_EXCL`+`fsync` gate, and the only
//! questions asked of the disk are the journal's own.
//!
//! What it records: which step of which run was claimed and which was
//! confirmed, under a stated binding. No bodies, no paths, no payloads. It
//! converts nothing, reads no store, switches no reference, builds no
//! candidate and decides nothing — `downgrade-decide` keeps the deciding.
//!
//! Step names are [`crate::downgrade_plan::Step::code`]'s six exact strings;
//! this module invents no parallel vocabulary.
//!
//! Every provisional name lives in [`provisional`] and nowhere else: the
//! public ones are the user's decision before any release.

#![forbid(unsafe_code)]

use std::path::Path;

use crate::attempt_store::{Journal, JournalError, Stage, BINDING_BYTES};
use crate::downgrade_plan::Step;

/// Every name this unit does not get to keep. One place, by instruction: the
/// op name, the two internal gate names and the answer's words are all
/// provisional until the user fixes the public surface.
pub mod provisional {
    /// The op name this unit answers to.
    pub const OP: &str = "convert-progress";
    /// **Borrowed, and the one name here that is not mine to coin.** The
    /// journal's key is `task` + `attempt` + `kind`, and `kind` is a closed
    /// set of six acts (`attempt_store.rs:310`) that this unit owns no edit
    /// to. So the step is carried in the *attempt* component, which this
    /// module does own, and one existing kind carries the port.
    ///
    /// The alternative is a request to the journal's owner for a kind of this
    /// unit's own; which of the two is right is a naming decision above this
    /// file, and it is held open deliberately. Nothing else depends on the
    /// choice: it is this constant and the two suffixes below.
    pub const PORT_KIND: &str = "deliver";
    /// The suffix of the *run's* anchor key — the row that holds the binding,
    /// written once per run, never rewritten, and so the thing a changed
    /// input is detected against.
    pub const ANCHOR_SUFFIX: &str = "a";
    /// The suffix of the row that records "this binding has begun", inside
    /// the binding's own key space.
    pub const BEGUN_SUFFIX: &str = "b";

    /// The answer's `run_state` words.
    pub const STATE_ABSENT: &str = "absent";
    pub const STATE_BEGUN: &str = "begun";
    pub const STATE_DISCARDED: &str = "discarded";

    /// The answer's per-step words. The first three are the journal's own
    /// [`crate::attempt_store::Stage`] rendered, not a second vocabulary.
    pub const STEP_ABSENT: &str = "absent";
    pub const STEP_PENDING: &str = "pending";
    pub const STEP_COMPLETED: &str = "completed";
    pub const STEP_UNRESOLVED: &str = "unresolved";
}

/// The six steps, in the spec's order (`G.md:153`), borrowed whole.
pub const STEPS: [Step; 6] = [
    Step::StopWriters,
    Step::PreserveWholeCurrentState,
    Step::VerifyTargetCapability,
    Step::BuildSeparateCandidate,
    Step::ConfirmOldReaderFitness,
    Step::AwaitApprovedSwitchDeviceNotBuilt,
];

/// The step a caller named, resolved against [`STEPS`].
///
/// # Errors
/// [`Refusal::UnknownStep`] for anything else — including a step name from
/// some other plan, which is the same mistake as a typo here.
pub fn step_by_code(code: &str) -> Result<Step, Refusal> {
    STEPS
        .iter()
        .copied()
        .find(|step| step.code() == code)
        .ok_or(Refusal::UnknownStep)
}

/// What the caller is asking the record to do. `Read` writes nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Begin,
    Claim,
    Confirm,
    Unresolved,
    Read,
}

/// Which run the record is about. Opaque identifiers; the journal validates
/// them and nothing here interprets them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Run {
    pub task: String,
    pub attempt: String,
}

/// The retry condition of `G.md:155`: the same reference point **and** the
/// same preserved copy, over the same input. A different one of any of the
/// three is a different binding, and steps are never shared across bindings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binding {
    pub reference_point: String,
    pub preserved_digest: String,
    pub source_digest: String,
}

/// Why the record refused. Each maps to exactly one wire code in
/// [`crate::convert_progress_op`]; none of them is ever reported as a state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// The root is not there, or the journal will not have it. Never treated
    /// as "an empty journal": an absent root is not a fresh run.
    JournalUnavailable,
    /// This binding never began here, so it has no claim to make.
    BindingMismatch,
    UnknownStep,
    /// `confirm` or `unresolved` for a step no one claimed.
    StepNotBegun,
    /// One confirmed step is not two. **Duplicate slots 0.**
    AlreadyConfirmed,
    RootNotAbsolute,
}

/// How far one step has got, as this unit reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StepState {
    Absent,
    Pending,
    Completed,
    Unresolved,
}

impl StepState {
    pub fn word(self) -> &'static str {
        match self {
            StepState::Absent => provisional::STEP_ABSENT,
            StepState::Pending => provisional::STEP_PENDING,
            StepState::Completed => provisional::STEP_COMPLETED,
            StepState::Unresolved => provisional::STEP_UNRESOLVED,
        }
    }
}

impl From<Stage> for StepState {
    fn from(stage: Stage) -> Self {
        match stage {
            Stage::Absent => StepState::Absent,
            Stage::Pending => StepState::Pending,
            Stage::Completed => StepState::Completed,
            Stage::Unresolved => StepState::Unresolved,
        }
    }
}

/// The whole answer: one decision, no steps held across calls.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Record {
    pub run_state: &'static str,
    /// All six steps, always, in [`STEPS`] order. A step missing from the
    /// answer would read as "not applicable"; absent is a state, not a gap.
    pub steps: Vec<(&'static str, StepState)>,
    pub confirmed: Vec<&'static str>,
    /// Confirmed under *this* binding, and therefore reusable on a retry
    /// (`12-recovery.md:20`). A claim nobody confirmed is never here, and an
    /// unresolved step is never here.
    pub reusable: Vec<&'static str>,
    /// A prior run of this task and attempt is on the disk under a different
    /// binding. The prior row is preserved and still readable under its own
    /// binding; nothing of it is reused here.
    pub discarded: bool,
}

impl Record {
    /// Always false, in every answer. No step value — not even a completed
    /// last step — ever means the candidate is exposed as complete: the
    /// switch device is not built, and this record is not where that would be
    /// said (`downgrade_plan.rs:195`).
    pub const fn candidate_exposed(&self) -> bool {
        false
    }
}

// ------------------------------------------------------------------ binding

/// How much of the binding digest scopes a key. Twelve bytes of a sha256,
/// which is what separates two bindings' key spaces; it is not a security
/// boundary and nothing is authorized by it.
const SCOPE_HEX: usize = 24;

/// The binding digest: sha256 over the three stated fields, length-prefixed so
/// no two different triples produce the same message.
fn digest(binding: &Binding) -> [u8; BINDING_BYTES] {
    let mut message = String::new();
    for field in [
        &binding.reference_point,
        &binding.preserved_digest,
        &binding.source_digest,
    ] {
        message.push_str(&field.len().to_string());
        message.push(':');
        message.push_str(field);
    }
    let hex = crate::snapshot::sha256(message.as_bytes());
    let bytes = hex.as_bytes();
    let mut out = [0u8; BINDING_BYTES];
    for (slot, pair) in out.iter_mut().zip(bytes.chunks_exact(2)) {
        *slot = (hex_nibble(pair[0]) << 4) | hex_nibble(pair[1]);
    }
    out
}

/// One lowercase hex character. The input is this crate's own sha256 output,
/// so anything else is a bug here rather than a caller's doing.
fn hex_nibble(byte: u8) -> u8 {
    match byte {
        b'0'..=b'9' => byte - b'0',
        b'a'..=b'f' => byte - b'a' + 10,
        other => unreachable!("sha256 hex contains {other:?}"),
    }
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// The journal keys of one run under one binding.
///
/// Every one of them is `SCOPE_HEX` hex characters and a short suffix, so a
/// long attempt id can never make a key the journal refuses for its length —
/// the identifiers are derived, never pasted.
struct Keys {
    /// The run's one anchor: `attempt` alone, so a second binding for the
    /// same run lands on the *same* row and is therefore detected.
    anchor: String,
    /// "This binding has begun", in the binding's own key space.
    begun: String,
    /// One per step of [`STEPS`], in order. Scoped by binding, so a changed
    /// input neither reads nor overwrites the prior binding's steps.
    steps: Vec<String>,
}

fn keys(run: &Run, digest: &[u8; BINDING_BYTES]) -> Keys {
    let run_scope = scope_hex(&format!("run:{}:{}", run.attempt.len(), run.attempt));
    let bind_scope = scope_hex(&format!(
        "bind:{}:{}:{}",
        run.attempt.len(),
        run.attempt,
        hex(digest)
    ));
    Keys {
        anchor: format!("{run_scope}.{}", provisional::ANCHOR_SUFFIX),
        begun: format!("{bind_scope}.{}", provisional::BEGUN_SUFFIX),
        steps: (0..STEPS.len())
            .map(|index| format!("{bind_scope}.{index}"))
            .collect(),
    }
}

/// The fixed-width scope of one key component.
fn scope_hex(message: &str) -> String {
    crate::snapshot::sha256(message.as_bytes())[..SCOPE_HEX].to_string()
}

// ------------------------------------------------------------------- the op

/// Answer one question about one run's progress record.
///
/// The root is the caller's: it is never created, and an absent one is a
/// refusal rather than an empty journal (`attempt_store.rs:510`). Nothing is
/// held across calls — the disk is the state.
///
/// # Errors
/// Every [`Refusal`], and nothing else: no caller input panics here.
pub fn apply(
    root: &Path,
    run: &Run,
    binding: &Binding,
    action: Action,
    step: Option<&str>,
) -> Result<Record, Refusal> {
    if !root.is_absolute() {
        return Err(Refusal::RootNotAbsolute);
    }
    let journal = Journal::open(root).map_err(|_| Refusal::JournalUnavailable)?;
    let value = digest(binding);
    let keys = keys(run, &value);

    // The run's one anchor. Written once and never rewritten, so a second
    // binding for the same run is detected rather than silently adopted.
    let discarded = match action {
        Action::Begin => begin_anchor(&journal, run, &keys, &value)?,
        _ => anchor_state(&journal, run, &keys, &value)?,
    };

    match action {
        // Begun-ness is per binding and lives inside that binding's own key
        // space, so beginning again under a changed input leaves the prior
        // binding's rows exactly as they were (REC02; `G.md:155`).
        Action::Begin => start(&journal, run, &keys.begun, &value)?,
        Action::Read => {}
        Action::Claim | Action::Confirm | Action::Unresolved => {
            let step = step_by_code(step.ok_or(Refusal::UnknownStep)?)?;
            let key = &keys.steps[STEPS.iter().position(|s| *s == step).expect("a known step")];
            if !begun(&journal, run, &keys)? {
                return Err(Refusal::BindingMismatch);
            }
            match action {
                Action::Claim => start(&journal, run, key, &value)?,
                Action::Confirm => confirm(&journal, run, key)?,
                Action::Unresolved => unresolved(&journal, run, key)?,
                Action::Begin | Action::Read => unreachable!("answered above"),
            }
        }
    }

    read(&journal, run, &keys, discarded)
}

// -------------------------------------------------------------- the actions

/// Take the run's anchor for this binding. `true` when a *different* binding
/// is already anchored: the input changed, and this run's prior row is
/// preserved under its own binding rather than reused under this one.
fn begin_anchor(
    journal: &Journal,
    run: &Run,
    keys: &Keys,
    value: &[u8; BINDING_BYTES],
) -> Result<bool, Refusal> {
    match journal.reserve_bound(&run.task, &keys.anchor, provisional::PORT_KIND, value) {
        Ok(()) => Ok(false),
        // A binding is written once (store10). A different one on the disk is
        // precisely the changed input this unit has to notice.
        Err(JournalError::BindingAlreadyWritten) => Ok(true),
        // This run already began. Which binding it began under is the
        // question, and only the digest answers it.
        Err(JournalError::AlreadyStarted) => anchor_state(journal, run, keys, value),
        Err(_) => Err(Refusal::JournalUnavailable),
    }
}

/// Read-only: whose binding is anchored for this run. An unbound or absent
/// anchor discards nothing — there is no prior input for this one to differ
/// from.
fn anchor_state(
    journal: &Journal,
    run: &Run,
    keys: &Keys,
    value: &[u8; BINDING_BYTES],
) -> Result<bool, Refusal> {
    use crate::attempt_store::Binding as Bound;
    match journal.binding(&run.task, &keys.anchor, provisional::PORT_KIND, value) {
        Ok(Bound::Differs) => Ok(true),
        Ok(Bound::Matches | Bound::Unbound) => Ok(false),
        Err(_) => Err(Refusal::JournalUnavailable),
    }
}

/// Reserve one gate, bound, treating "already reserved" as done: beginning or
/// claiming twice adds no slot and changes no record.
fn start(
    journal: &Journal,
    run: &Run,
    key: &str,
    value: &[u8; BINDING_BYTES],
) -> Result<(), Refusal> {
    match journal.reserve_bound(&run.task, key, provisional::PORT_KIND, value) {
        Ok(()) | Err(JournalError::AlreadyStarted) => Ok(()),
        Err(JournalError::AlreadyCompleted | JournalError::AlreadyUnresolved) => {
            Err(Refusal::AlreadyConfirmed)
        }
        Err(JournalError::BindingAlreadyWritten) => Err(Refusal::BindingMismatch),
        Err(_) => Err(Refusal::JournalUnavailable),
    }
}

/// Has this binding begun? Begun-ness is the one thing a claim requires, and
/// a claim under a binding that never began is not this run's to make.
fn begun(journal: &Journal, run: &Run, keys: &Keys) -> Result<bool, Refusal> {
    match journal.status(&run.task, &keys.begun, provisional::PORT_KIND) {
        Ok(stage) => Ok(stage != Stage::Absent),
        Err(_) => Err(Refusal::JournalUnavailable),
    }
}

/// Confirm a claimed step. Stricter than the journal on purpose: the journal
/// lets a *trusted independent reconciliation* complete an adjudicated gate
/// (C09 step 2), and this op is no such thing, so an adjudicated step stays
/// adjudicated here (`attempt_store.rs:126-129`).
fn confirm(journal: &Journal, run: &Run, key: &str) -> Result<(), Refusal> {
    match journal.status(&run.task, key, provisional::PORT_KIND) {
        Ok(Stage::Absent) => return Err(Refusal::StepNotBegun),
        Ok(Stage::Completed | Stage::Unresolved) => return Err(Refusal::AlreadyConfirmed),
        Ok(Stage::Pending) => {}
        Err(_) => return Err(Refusal::JournalUnavailable),
    }
    match journal.complete(&run.task, key, provisional::PORT_KIND) {
        Ok(()) => Ok(()),
        Err(JournalError::NotStarted) => Err(Refusal::StepNotBegun),
        Err(JournalError::AlreadyCompleted) => Err(Refusal::AlreadyConfirmed),
        Err(_) => Err(Refusal::JournalUnavailable),
    }
}

/// Label a claimed step undeterminable. Never a completion and never a
/// reopening.
fn unresolved(journal: &Journal, run: &Run, key: &str) -> Result<(), Refusal> {
    match journal.record_unresolved(&run.task, key, provisional::PORT_KIND) {
        Ok(()) | Err(JournalError::AlreadyUnresolved) => Ok(()),
        Err(JournalError::NotStarted) => Err(Refusal::StepNotBegun),
        Err(JournalError::AlreadyCompleted) => Err(Refusal::AlreadyConfirmed),
        Err(_) => Err(Refusal::JournalUnavailable),
    }
}

/// The whole record, read from the disk and nowhere else.
fn read(journal: &Journal, run: &Run, keys: &Keys, discarded: bool) -> Result<Record, Refusal> {
    let mut steps = Vec::with_capacity(STEPS.len());
    let mut confirmed = Vec::new();
    for (step, key) in STEPS.iter().zip(&keys.steps) {
        let stage = journal
            .status(&run.task, key, provisional::PORT_KIND)
            .map_err(|_| Refusal::JournalUnavailable)?;
        let state = StepState::from(stage);
        if state == StepState::Completed {
            confirmed.push(step.code());
        }
        steps.push((step.code(), state));
    }
    let run_state = if discarded {
        provisional::STATE_DISCARDED
    } else if begun(journal, run, keys)? {
        provisional::STATE_BEGUN
    } else {
        provisional::STATE_ABSENT
    };
    // A discarded binding reuses nothing: its steps are the prior binding's,
    // preserved and readable there, and not this one's to resume.
    let reusable = if discarded {
        Vec::new()
    } else {
        confirmed.clone()
    };
    Ok(Record {
        run_state,
        steps,
        confirmed,
        reusable,
        discarded,
    })
}
