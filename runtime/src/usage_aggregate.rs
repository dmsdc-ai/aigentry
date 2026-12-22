//! U29 — I06's local half: usage folded out of records the host already holds.
//!
//! Scope. No provider account and no billing API exists here, and `I.md:105`
//! forbids external send of the observation record before a retention policy is
//! decided. What is local, and all this module does, is the **aggregation**:
//! fold the usage fields a record already carries into a per-source total, keep
//! attempts apart, count a provider record once, and say plainly how much is
//! unconfirmed. The provider fetch is not here and is not stubbed.
//!
//! Pure, in the sense `records.rs:1-22` sets for its peer C02: no file, clock,
//! socket, randomness or state between calls. Every fact arrives in the
//! request.
//!
//! Three readings this module exists to hold:
//!
//! * **미제공은 미확인이다** (`I.md:101`). A field the provider did not supply
//!   stays absent in the answer. It is never `0`, never imputed from a
//!   neighbour, and never silently dropped — an absent cost raises
//!   `amount_unconfirmed`, which is why a zero can never be asserted
//!   (`I.md:109`).
//! * **A collection failure is not evidence of completion** (`I.md:103`). The
//!   contract state is read from the gate and reported as the gate's own word;
//!   nothing here upgrades it, and a task with no usage record at all keeps
//!   whatever the gate said.
//! * **Different billing inclusion is not summed** (`I.md:105`). Two sources
//!   that count the same tokens differently are reported side by side with the
//!   reason, and **no single total is produced anywhere in the answer**.
//!
//! The completion vocabulary is `attempt_store.rs`'s [`Stage`] words — absent,
//! pending, completed, unresolved — reused rather than restated.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;

/// Every refusal, as one closed vocabulary. Each renders `usage_aggregate/<n>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    ScopeAbsent,
    RecordNotARecord,
    PromptBodyPresent,
    AttemptIdAbsent,
}

impl Refusal {
    pub fn as_str(self) -> &'static str {
        match self {
            Refusal::ScopeAbsent => "usage_aggregate/scope_absent",
            Refusal::RecordNotARecord => "usage_aggregate/record_not_a_record",
            Refusal::PromptBodyPresent => "usage_aggregate/prompt_body_present",
            Refusal::AttemptIdAbsent => "usage_aggregate/attempt_id_absent",
        }
    }
}

/// The contract word, read from the gate and never re-decided here. Mirrors
/// `attempt_store::Stage`; C10/I04 own the decision, U29 only reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Contract {
    Absent,
    Pending,
    Completed,
    Unresolved,
}

impl Contract {
    pub fn as_str(self) -> &'static str {
        match self {
            Contract::Absent => "absent",
            Contract::Pending => "pending",
            Contract::Completed => "completed",
            Contract::Unresolved => "unresolved",
        }
    }
}

/// One usage record as some provider reported it. Every count is an `Option`:
/// absent is absent, all the way through to the answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Usage {
    pub task: String,
    pub attempt: String,
    /// The provider's own id for this usage record. Two records sharing it are
    /// one record seen twice (`I.md:103`), whether from a retry or a re-collect
    /// after an interrupted write (I06-R).
    pub usage_id: String,
    pub source: String,
    pub model: Option<String>,
    pub input: Option<u64>,
    pub cached: Option<u64>,
    pub output: Option<u64>,
    pub reasoning: Option<u64>,
    /// The charged amount. `None` is **unconfirmed**, never zero (`I.md:109`).
    pub amount: Option<u64>,
    /// How this source's billing includes the counts — for example whether
    /// cached tokens sit inside `input` or are charged apart. Absent means the
    /// caller did not state it, which is not the same as agreeing with anyone.
    pub inclusion: Option<String>,
    /// The recording of this row was interrupted, as the caller reports it
    /// (I06-R). Such a row is excluded from the figures **and named**.
    pub incomplete: bool,
}

/// One end event. Also deduplicated by its own id (I06-N, I06-R).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EndEvent {
    pub task: String,
    pub attempt: String,
    pub end_event_id: String,
    pub gate: String,
    pub contract: Contract,
}

/// Tokens a screen showed while work progressed. Deliberately its own type:
/// `I.md:107` keeps the progress figure apart from the billing record, and a
/// shared type is how the two end up added together by accident.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Progress {
    pub task: String,
    pub attempt: String,
    pub source: String,
    pub tokens: Option<u64>,
}

/// A record target that could not be written, as the caller reports it
/// (I06-X). It is an observation about the *recording*, never about the work:
/// the task's own state is whatever the gate says, and nothing is rerun.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    pub task: String,
    pub attempt: String,
    pub reason: String,
}

/// What the caller handed in, already parsed.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Request {
    pub scope: String,
    pub usage: Vec<Usage>,
    pub end_events: Vec<EndEvent>,
    pub observation_failures: Vec<Failure>,
    pub screen_progress: Vec<Progress>,
}

/// One attempt, kept apart from every other attempt of the same task
/// (`I.md:103`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttemptRow {
    pub task: String,
    pub attempt: String,
    /// The gate's own word. Reported, never upgraded.
    pub contract: Contract,
    /// Distinct usage records seen for this attempt, after deduplication.
    pub usage_records: usize,
    /// Distinct end events, after deduplication.
    pub end_events: usize,
}

/// One source's folded usage. Every count is an `Option` and stays absent when
/// no record supplied it: a sum of nothing is not `0` (`I.md:101`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceRow {
    pub source: String,
    pub model: Option<String>,
    pub input: Option<u64>,
    pub cached: Option<u64>,
    pub output: Option<u64>,
    pub reasoning: Option<u64>,
    /// The sum of the amounts that were actually supplied — absent when the
    /// source's own records disagree about how it bills, because then there is
    /// no statement to report a total under. `Some(0)` (nothing was charged)
    /// and `None` (nothing may be added up) are different answers.
    pub amount_known: Option<u64>,
    /// How many records of this source carried no amount. The pair is the whole
    /// point: a known total beside the count of what is not known (`I.md:109`).
    pub amount_unconfirmed: usize,
    /// The billing inclusion this source stated, kept so that two sources can
    /// be compared without either being rewritten. Present only when **every**
    /// record of the source stated the same thing: it is never one record's
    /// statement standing in for the rest.
    pub inclusion: Option<String>,
    /// How the source's records answered on inclusion. Four answers, because
    /// "nobody said" and "they disagree" are not the same fact, and neither is
    /// the same as "some said and some did not".
    pub inclusion_state: Inclusion,
    /// The model this source's records named, present only when they all named
    /// the same one. A disagreement cannot change a token count — a count is a
    /// count whichever model produced it — so the totals stand and only the
    /// label is withheld; see `model_state`.
    pub model_state: Stated,
}

/// What a source's records said about one attribute they all carry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Inclusion {
    /// Every record stated the same inclusion.
    Stated,
    /// No record stated one. Nothing to disagree with, so the figures stand.
    NotStated,
    /// Records stated different inclusions. Nothing may be summed.
    Conflicting,
    /// Some records stated one and others stated nothing. Nothing may be
    /// summed: the silent records may or may not be on the stated convention.
    PartlyStated,
}

/// The same three answers for an attribute whose disagreement withholds the
/// label but not the figures.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stated {
    Stated,
    NotStated,
    Differs,
}

/// A source that cannot be added to another, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotSummable {
    pub source: String,
    pub reason: &'static str,
}

/// The whole answer. There is deliberately **no total field anywhere**: a
/// cross-source total cannot be produced without knowing that the sources
/// charge the same way (`I.md:105`).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Answer {
    pub scope: String,
    pub by_source: Vec<SourceRow>,
    /// Sources whose figures must not be added together (`I.md:105`).
    pub not_summable: Vec<NotSummable>,
    /// Records that could not be written. Carried through unchanged.
    pub observation_failures: Vec<Failure>,
    /// Rows left out of the figures, each with the reason it was left out.
    pub excluded: Vec<Failure>,
    /// Screen progress, reported apart from every billed figure (I06-CH).
    pub screen_progress: Vec<Progress>,
    pub attempts: Vec<AttemptRow>,
    /// Records with no amount, across every source.
    pub unconfirmed: usize,
}

/// Fold one request. Same request, same answer.
pub fn aggregate(req: &Request) -> Answer {
    // Attempts are keyed by (task, attempt) and ordered, so the answer does not
    // depend on the order the records arrived in.
    let mut rows: BTreeMap<(String, String), AttemptRow> = BTreeMap::new();
    let mut sources: BTreeMap<String, SourceRow> = BTreeMap::new();
    let mut unconfirmed = 0usize;
    let mut excluded: Vec<Failure> = Vec::new();
    let mut seen_usage: Vec<String> = Vec::new();
    let mut seen_end: Vec<String> = Vec::new();

    for u in &req.usage {
        let row = row_for(&mut rows, &u.task, &u.attempt);
        if u.incomplete {
            // Named, then set aside. An excluded row is not an unconfirmed
            // amount either: nobody knows what it would have said.
            excluded.push(Failure {
                task: u.task.clone(),
                attempt: u.attempt.clone(),
                reason: "row_incomplete".to_string(),
            });
            continue;
        }
        if seen_usage.contains(&u.usage_id) {
            // Already folded. Counting it again is the double charge
            // `I.md:103` forbids, whether it is a retry or a re-collection.
            continue;
        }
        seen_usage.push(u.usage_id.clone());
        row.usage_records += 1;
        fold_source(&mut sources, u, &mut unconfirmed);
    }
    for e in &req.end_events {
        let row = row_for(&mut rows, &e.task, &e.attempt);
        if !seen_end.contains(&e.end_event_id) {
            seen_end.push(e.end_event_id.clone());
            row.end_events += 1;
        }
        // The gate's word, taken as stated. A second copy of the same event
        // says nothing new, and two events never add up to a stronger claim.
        row.contract = e.contract;
    }

    let mut by_source: Vec<SourceRow> = sources.into_values().collect();
    for row in &mut by_source {
        withhold_totals(row);
    }
    Answer {
        scope: req.scope.clone(),
        not_summable: not_summable(&by_source),
        // Carried, not interpreted: a failure to record is not a fact about
        // the task (`I.md:103`), so nothing above reads it.
        observation_failures: req.observation_failures.clone(),
        excluded,
        // Never folded into `by_source`: a progress token was not charged.
        screen_progress: req.screen_progress.clone(),
        by_source,
        attempts: rows.into_values().collect(),
        unconfirmed,
    }
}

/// A source whose records disagree about how it bills reports **no total**:
/// the figures are withheld rather than summed under one record's statement.
/// `amount_unconfirmed` stays — how many records carried no amount is a fact
/// about the records, not a figure derived from a billing convention.
fn withhold_totals(row: &mut SourceRow) {
    if matches!(
        row.inclusion_state,
        Inclusion::Conflicting | Inclusion::PartlyStated
    ) {
        row.input = None;
        row.cached = None;
        row.output = None;
        row.reasoning = None;
        row.amount_known = None;
    }
}

/// Which sources must not be added together. Two **stated** inclusions that
/// disagree put *both* sources on the list: the answer says the figures cannot
/// be combined, and does not pick one of the two conventions to normalise to.
fn not_summable(by_source: &[SourceRow]) -> Vec<NotSummable> {
    // A source whose own records disagree is named first and on its own terms:
    // the per-source row is this unit's only total, so a disagreement inside
    // one source is exactly what a disagreement between two sources is.
    let mut within: Vec<NotSummable> = by_source
        .iter()
        .filter_map(|row| {
            let reason = match row.inclusion_state {
                Inclusion::Conflicting => "inclusion_differs_within_source",
                Inclusion::PartlyStated => "inclusion_partly_stated",
                Inclusion::Stated | Inclusion::NotStated => return None,
            };
            Some(NotSummable {
                source: row.source.clone(),
                reason,
            })
        })
        .collect();
    within.extend(across(by_source));
    within
}

/// Which sources must not be added to **each other**.
fn across(by_source: &[SourceRow]) -> Vec<NotSummable> {
    let mut stated: Vec<&str> = by_source
        .iter()
        .filter_map(|row| row.inclusion.as_deref())
        .collect();
    stated.sort_unstable();
    stated.dedup();
    if stated.len() < 2 {
        return Vec::new();
    }
    by_source
        .iter()
        .filter(|row| row.inclusion.is_some())
        .map(|row| NotSummable {
            source: row.source.clone(),
            reason: "billing_inclusion_differs",
        })
        .collect()
}

/// Fold one usage record into its source's row. An absent count leaves the
/// field absent; it does not start a running total at `0`.
fn fold_source(sources: &mut BTreeMap<String, SourceRow>, u: &Usage, unconfirmed: &mut usize) {
    let row = sources
        .entry(u.source.clone())
        .or_insert_with(|| SourceRow {
            source: u.source.clone(),
            model: u.model.clone(),
            input: None,
            cached: None,
            output: None,
            reasoning: None,
            amount_known: Some(0),
            amount_unconfirmed: 0,
            inclusion: u.inclusion.clone(),
            // The first record only *starts* these. Both are folded against
            // every later record below, and either can be taken back.
            inclusion_state: match &u.inclusion {
                Some(_) => Inclusion::Stated,
                None => Inclusion::NotStated,
            },
            model_state: match &u.model {
                Some(_) => Stated::Stated,
                None => Stated::NotStated,
            },
        });
    fold_inclusion(row, u);
    fold_model(row, u);
    add(&mut row.input, u.input);
    add(&mut row.cached, u.cached);
    add(&mut row.output, u.output);
    add(&mut row.reasoning, u.reasoning);
    match u.amount {
        Some(amount) => {
            row.amount_known = Some(row.amount_known.unwrap_or(0).saturating_add(amount))
        }
        None => {
            // Not supplied is not nothing (`I.md:109`): it is one more thing
            // this answer cannot speak for.
            row.amount_unconfirmed += 1;
            *unconfirmed += 1;
        }
    }
}

/// Fold one record's inclusion into the source's standing answer. A statement
/// that differs from the standing one, or a silence beside a statement, moves
/// the source to an answer no total can be reported under; once there, it never
/// moves back, because a later agreeing record does not un-disagree the earlier.
fn fold_inclusion(row: &mut SourceRow, u: &Usage) {
    row.inclusion_state = match (row.inclusion_state, &row.inclusion, &u.inclusion) {
        (Inclusion::Conflicting, _, _) => Inclusion::Conflicting,
        (Inclusion::PartlyStated, _, _) => Inclusion::PartlyStated,
        (Inclusion::Stated, Some(held), Some(stated)) if held == stated => Inclusion::Stated,
        (Inclusion::Stated, _, Some(_)) => Inclusion::Conflicting,
        (Inclusion::Stated, _, None) => Inclusion::PartlyStated,
        (Inclusion::NotStated, _, Some(_)) => Inclusion::PartlyStated,
        (Inclusion::NotStated, _, None) => Inclusion::NotStated,
    };
    if row.inclusion_state != Inclusion::Stated {
        // Neither statement is adopted, and silence is not adoption either.
        row.inclusion = None;
    }
}

/// The same fold for the model. A disagreement withholds the label only: the
/// counts remain counts of tokens and stay addable (see the `model` doc).
fn fold_model(row: &mut SourceRow, u: &Usage) {
    row.model_state = match (row.model_state, &row.model, &u.model) {
        (Stated::Differs, _, _) => Stated::Differs,
        (Stated::Stated, Some(held), Some(named)) if held == named => Stated::Stated,
        (Stated::Stated, _, _) => Stated::Differs,
        (Stated::NotStated, _, Some(_)) => Stated::Differs,
        (Stated::NotStated, _, None) => Stated::NotStated,
    };
    if row.model_state != Stated::Stated {
        row.model = None;
    }
}

/// `None + None = None`. Only a supplied figure starts a total.
fn add(total: &mut Option<u64>, value: Option<u64>) {
    if let Some(value) = value {
        *total = Some(total.unwrap_or(0).saturating_add(value));
    }
}

fn row_for<'a>(
    rows: &'a mut BTreeMap<(String, String), AttemptRow>,
    task: &str,
    attempt: &str,
) -> &'a mut AttemptRow {
    rows.entry((task.to_string(), attempt.to_string()))
        .or_insert_with(|| AttemptRow {
            task: task.to_string(),
            attempt: attempt.to_string(),
            // Nothing observed about the gate yet. `Absent` is only ever said
            // when the record is known not to be there, so an attempt with no
            // end event keeps the caller's own gate reading, supplied below.
            contract: Contract::Absent,
            usage_records: 0,
            end_events: 0,
        })
}
