//! A05 — project create and open: the *decision kernel*.
//!
//! This module decides which entries a project needs and judges what a harness
//! reports after applying them. It reads nothing, writes nothing, creates no
//! directory, starts no service and resolves no path: a root is an opaque
//! label the A04 layer already approved, and every entry label is relative by
//! construction. An absolute path, a parent traversal or any character outside
//! the closed alphabet cannot be accepted — not sanitised, refused.
//!
//! Unknown is never clean. An unreadable or unknown manifest version refuses
//! every change rather than being treated as "nothing there yet", exactly as
//! the isolation kernel holds on evidence nobody gathered.

use std::collections::BTreeMap;
use std::collections::BTreeSet;

/// The label alphabet, as used by the sibling kernels, extended only by a
/// forward slash between segments: ASCII letters, digits, hyphen, underscore
/// and dot inside a segment, segments joined by `/`, 1 to 64 bytes per segment
/// and 255 overall.
///
/// A leading slash, a trailing slash, an empty segment, `.` or `..` as a
/// segment, a backslash or a drive letter all fail — so no accepted label can
/// escape the approved root.
#[must_use]
pub fn is_entry_label(value: &str) -> bool {
    if value.is_empty() || value.len() > 255 || value.starts_with('/') {
        return false;
    }
    value.split('/').all(is_segment)
}

fn is_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment.len() <= 64
        && segment != "."
        && segment != ".."
        && segment
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// A root label: an opaque identifier A04 already approved. Never a path this
/// module resolves, and it may not look like one.
#[must_use]
pub fn is_root_label(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// What the caller is asking for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestKind {
    /// Find out what is there. Never plans a write.
    Discover,
    /// Make a project at this root.
    Create,
    /// Use the project at this root. Never upgrades, writes or starts anything.
    Open,
}

/// One template or observed entry: a relative label and the digest of its
/// content.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub label: String,
    pub digest: String,
}

/// What the harness knows about the tree.
///
/// Three-way on purpose, and closed. A tree that was never listed is not an
/// empty tree: reading silence as emptiness is what turns a `Create` into a
/// write over a user's own files. Both "not observed" and "observed empty"
/// exist so the harness can say which it means, and the kernel never has to
/// guess.
///
/// [`Observation::Observed`] asserts a **complete** listing of the managed
/// names. A partial listing cannot be expressed by this type and must be
/// reported as [`Observation::NotObserved`]: a three-way value cannot carry
/// "these entries, and possibly others I did not see", and inventing a fourth
/// state would only move the same silence one level down — the kernel would
/// still have to decide what the unseen part contains. Refusing is the only
/// answer that cannot be wrong.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Observation {
    /// Nobody listed the tree, or the listing failed. Refuses every request.
    NotObserved,
    /// Listed in full, and there is nothing there.
    ObservedEmpty,
    /// Listed in full; these are the entries, and there are no others.
    Observed(Vec<Entry>),
}

impl Observation {
    /// A complete listing. An empty one becomes [`Observation::ObservedEmpty`],
    /// so the two can never disagree about the same fact.
    #[must_use]
    pub fn observed(entries: Vec<Entry>) -> Self {
        if entries.is_empty() {
            Observation::ObservedEmpty
        } else {
            Observation::Observed(entries)
        }
    }

    /// The entries of a complete listing, or `None` when the tree was never
    /// listed. `Some(&[])` is an observed-empty tree — a fact, not a silence.
    #[must_use]
    pub fn entries(&self) -> Option<&[Entry]> {
        match self {
            Observation::NotObserved => None,
            Observation::ObservedEmpty => Some(&[]),
            Observation::Observed(entries) => Some(entries.as_slice()),
        }
    }

    /// Whether the tree was listed at all.
    #[must_use]
    pub fn is_observed(&self) -> bool {
        self.entries().is_some()
    }
}

/// The managed manifest a previous run left behind, as the harness read it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Manifest {
    /// No manifest is present: this root has never been managed.
    Absent,
    /// Read, and understood.
    Read {
        /// The manifest's declared version.
        version: u32,
        /// The fingerprint of the plan that produced it.
        fingerprint: String,
        /// The root the manifest says it belongs to.
        root: String,
    },
    /// Present but could not be read. Unknown is never clean.
    Unreadable,
}

/// The manifest versions this kernel understands. A version outside this set
/// refuses every change rather than being guessed at.
pub const SUPPORTED_MANIFEST_VERSIONS: [u32; 1] = [1];

/// Who holds the single creator claim for a root, if anyone.
#[derive(Debug, Clone, Default)]
pub struct CreatorClaims {
    held: BTreeMap<String, String>,
}

impl CreatorClaims {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// The requester currently owning changes to `root`.
    #[must_use]
    pub fn holder(&self, root: &str) -> Option<&str> {
        self.held.get(root).map(String::as_str)
    }

    /// Takes the claim for `root`, or reports who already holds it. One root,
    /// one creator: the loser is told to re-plan, never to write.
    pub fn claim(&mut self, root: &str, requester: &str) -> Result<(), String> {
        match self.held.get(root) {
            Some(who) if who != requester => Err(who.clone()),
            _ => {
                self.held.insert(root.to_string(), requester.to_string());
                Ok(())
            }
        }
    }

    /// Releases a requester's claims.
    pub fn release(&mut self, requester: &str) {
        self.held.retain(|_, who| who != requester);
    }
}

/// One request, fully stated. No path, no handle, no file.
#[derive(Debug, Clone)]
pub struct PlanRequest {
    pub kind: RequestKind,
    /// The requester, for the single-creator rule.
    pub requester: String,
    /// The approved root, as an opaque label.
    pub root: String,
    /// The managed template: relative labels with content digests.
    pub template: Vec<Entry>,
    /// What the harness knows about the tree. Not a bare list: an unlisted
    /// tree refuses, it does not read as an empty one.
    pub observed: Observation,
    /// The managed manifest, as read.
    pub manifest: Manifest,
}

/// What to do with one entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// Missing, and the plan may create it.
    Add,
    /// Already there with exactly the managed content: leave it alone.
    Keep,
    /// A managed name holding different content. Never planned for writing,
    /// and its content is never described here.
    Conflict,
}

/// The plan for one entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedEntry {
    pub label: String,
    pub step: Step,
}

/// Why a request was refused. A closed vocabulary; no label is echoed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Refusal {
    /// The root label is not a label.
    RootNotALabel,
    /// The requester is not a label.
    RequesterNotALabel,
    /// A template entry label is absolute, traversing, or outside the alphabet.
    TemplateEntryNotALabel,
    /// An observed entry label is likewise unacceptable.
    ObservedEntryNotALabel,
    /// The tree was never listed. Nothing can be planned over a tree nobody
    /// looked at: every write would be a guess about the user's own files.
    TreeNotObserved,
    /// The same label appears twice in the template.
    DuplicateTemplateEntry,
    /// The same label appears twice in what was **observed**.
    ///
    /// a5op2 (Wave23Review): the per-entry step is decided by looking the
    /// template's label up in a map built from the observation list, so two rows
    /// for one name silently collapsed — the later row won and the user's own
    /// file was hidden behind it, planning `Keep` for a name that in fact holds
    /// something else. A tree cannot hold one name twice, so a list that says it
    /// does is not an observation of any tree: it is refused rather than
    /// reconciled, because choosing between the two rows would be a guess about
    /// the user's content and that is the one thing this kernel never makes.
    DuplicateObservedEntry,
    /// The manifest is present but could not be read.
    ManifestUnreadable,
    /// The manifest states a version this kernel does not understand.
    ManifestVersionUnknown,
    /// The manifest belongs to a different root: the root changed under the
    /// plan, so A04 must re-approve before anything proceeds.
    RootChanged,
    /// Another requester holds the single creator claim for this root.
    CreatorClaimHeld,
    /// An open was asked for where no managed project exists.
    NotAProject,
    /// The template is empty: there is no project to create.
    EmptyTemplate,
}

/// The identity evidence for a project, as decided from the inputs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectIdentity {
    pub root: String,
    /// The fingerprint of the managed template this plan is built from.
    pub plan_fingerprint: String,
    /// The fingerprint the existing manifest carries, when there is one.
    pub manifest_fingerprint: Option<String>,
    /// True when a managed manifest was read and belongs to this root.
    pub managed: bool,
}

/// The answer to one request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    pub identity: ProjectIdentity,
    pub kind: RequestKind,
    /// Every template entry, in template order.
    pub entries: Vec<PlannedEntry>,
    /// Labels this plan permits writing, in order. Empty for discover and open.
    pub writes: Vec<String>,
    /// Managed names holding different content. Never written.
    pub conflicts: Vec<String>,
}

impl Plan {
    /// Whether this plan asks for anything to be written at all.
    #[must_use]
    pub fn is_read_only(&self) -> bool {
        self.writes.is_empty()
    }
}

/// A fingerprint over the managed template: its labels and digests, in a fixed
/// order, so the same template always prints the same and any change of a
/// label or a digest changes it.
///
/// Not a cryptographic commitment — it identifies a plan, it does not attest
/// one. A harness that wants tamper evidence must sign the manifest itself.
#[must_use]
pub fn plan_fingerprint(template: &[Entry]) -> String {
    let ordered: BTreeMap<&str, &str> = template
        .iter()
        .map(|e| (e.label.as_str(), e.digest.as_str()))
        .collect();
    let mut out = String::from("a05v1");
    for (label, digest) in ordered {
        out.push(':');
        out.push_str(label);
        out.push('=');
        out.push_str(digest);
    }
    out
}

/// Decide one request: the project identity and a per-entry plan, or a refusal.
///
/// Pure: no I/O, no path resolution, no service, no cache.
///
/// # Errors
/// Returns the first [`Refusal`] that applies, in a fixed order: labels, then
/// the manifest, then the root, then the creator claim.
pub fn plan(request: &PlanRequest, claims: &mut CreatorClaims) -> Result<Plan, Refusal> {
    if !is_root_label(&request.root) {
        return Err(Refusal::RootNotALabel);
    }
    if !is_root_label(&request.requester) {
        return Err(Refusal::RequesterNotALabel);
    }
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    for entry in &request.template {
        if !is_entry_label(&entry.label) {
            return Err(Refusal::TemplateEntryNotALabel);
        }
        if !seen.insert(entry.label.as_str()) {
            return Err(Refusal::DuplicateTemplateEntry);
        }
    }
    // A tree nobody listed is refused before anything else is decided, and in
    // particular before the creator claim is taken: a refusal must leave no
    // claim behind. Every kind refuses, not only the writing one — a plan
    // whose per-entry steps were computed from silence would report `Add` for
    // files that are in fact present, which is a false answer even when it is
    // never written.
    let Some(observed) = request.observed.entries() else {
        return Err(Refusal::TreeNotObserved);
    };
    let mut seen_observed: BTreeSet<&str> = BTreeSet::new();
    for entry in observed {
        if !is_entry_label(&entry.label) {
            return Err(Refusal::ObservedEntryNotALabel);
        }
        if !seen_observed.insert(entry.label.as_str()) {
            return Err(Refusal::DuplicateObservedEntry);
        }
    }

    // The manifest decides whether anything may proceed. Unknown is never
    // clean: unreadable or an unrecognised version refuses every change.
    let (managed, manifest_fingerprint) = match &request.manifest {
        Manifest::Unreadable => return Err(Refusal::ManifestUnreadable),
        Manifest::Read {
            version,
            fingerprint,
            root,
        } => {
            if !SUPPORTED_MANIFEST_VERSIONS.contains(version) {
                return Err(Refusal::ManifestVersionUnknown);
            }
            // A manifest from another root means the root moved under the
            // plan: A04 re-approval, not a silent adoption.
            if root != &request.root {
                return Err(Refusal::RootChanged);
            }
            (true, Some(fingerprint.clone()))
        }
        Manifest::Absent => (false, None),
    };

    if request.kind != RequestKind::Discover && request.template.is_empty() {
        return Err(Refusal::EmptyTemplate);
    }
    if request.kind == RequestKind::Open && !managed {
        return Err(Refusal::NotAProject);
    }
    // One root, one creator. The loser is told to re-plan and owns nothing.
    if request.kind == RequestKind::Create {
        if let Err(_holder) = claims.claim(&request.root, &request.requester) {
            return Err(Refusal::CreatorClaimHeld);
        }
    }

    // Safe by construction: a tree that was not observed refused above.
    let present: BTreeMap<&str, &str> = observed
        .iter()
        .map(|e| (e.label.as_str(), e.digest.as_str()))
        .collect();

    let mut entries = Vec::with_capacity(request.template.len());
    let mut writes = Vec::new();
    let mut conflicts = Vec::new();
    for entry in &request.template {
        let step = match present.get(entry.label.as_str()) {
            None => Step::Add,
            Some(found) if *found == entry.digest => Step::Keep,
            // A managed name holding something else: the user's content stands.
            Some(_) => Step::Conflict,
        };
        match step {
            // Only a create may write, and only what is actually missing.
            Step::Add if request.kind == RequestKind::Create => {
                writes.push(entry.label.clone());
            }
            Step::Conflict => conflicts.push(entry.label.clone()),
            _ => {}
        }
        entries.push(PlannedEntry {
            label: entry.label.clone(),
            step,
        });
    }

    Ok(Plan {
        identity: ProjectIdentity {
            root: request.root.clone(),
            plan_fingerprint: plan_fingerprint(&request.template),
            manifest_fingerprint,
            managed,
        },
        kind: request.kind,
        entries,
        writes,
        conflicts,
    })
}

/// What a harness says it did after applying a plan.
#[derive(Debug, Clone)]
pub struct ApplyResult {
    /// The fingerprint of the plan it applied.
    pub plan_fingerprint: String,
    /// Labels it reports as written.
    pub written: Vec<String>,
    /// The tree as observed afterwards. Same three-way value as the plan's:
    /// an apply nobody checked is never judged complete.
    pub observed: Observation,
}

/// How an apply measured up against its plan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApplyVerdict {
    /// Everything the plan permitted is present with the managed content.
    Complete,
    /// Some permitted entries are still missing; these labels, in plan order.
    Incomplete { missing: Vec<String> },
    /// The result does not match the plan it claims. Refused outright.
    Rejected { reasons: Vec<ApplyFault> },
}

/// What was wrong with an apply result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ApplyFault {
    /// The result names a different plan than the one judged.
    FingerprintMismatch,
    /// A label was written that the plan did not permit.
    WroteUnplannedEntry,
    /// A conflicting entry was written over. The one thing that must not
    /// happen, and the reason this module exists.
    OverwroteConflict,
    /// A written entry does not hold the managed content afterwards.
    ContentNotAsPlanned,
    /// An observed label is not a label.
    ObservedEntryNotALabel,
    /// The tree was not listed after the apply, so nothing about it is known.
    /// An unchecked apply is rejected, never reported complete.
    TreeNotObserved,
}

/// Judge an apply result against the plan it claims to implement.
#[must_use]
pub fn judge_apply(plan: &Plan, result: &ApplyResult, template: &[Entry]) -> ApplyVerdict {
    let mut faults: BTreeSet<ApplyFault> = BTreeSet::new();
    if result.plan_fingerprint != plan.identity.plan_fingerprint {
        faults.insert(ApplyFault::FingerprintMismatch);
    }
    let after = result.observed.entries().unwrap_or(&[]);
    if !result.observed.is_observed() {
        faults.insert(ApplyFault::TreeNotObserved);
    }
    for entry in after {
        if !is_entry_label(&entry.label) {
            faults.insert(ApplyFault::ObservedEntryNotALabel);
        }
    }
    for label in &result.written {
        if plan.conflicts.contains(label) {
            faults.insert(ApplyFault::OverwroteConflict);
        } else if !plan.writes.contains(label) {
            faults.insert(ApplyFault::WroteUnplannedEntry);
        }
    }
    let wanted: BTreeMap<&str, &str> = template
        .iter()
        .map(|e| (e.label.as_str(), e.digest.as_str()))
        .collect();
    let present: BTreeMap<&str, &str> = after
        .iter()
        .map(|e| (e.label.as_str(), e.digest.as_str()))
        .collect();
    for label in &result.written {
        if let Some(expected) = wanted.get(label.as_str()) {
            if present.get(label.as_str()) != Some(expected) {
                faults.insert(ApplyFault::ContentNotAsPlanned);
            }
        }
    }
    if !faults.is_empty() {
        return ApplyVerdict::Rejected {
            reasons: faults.into_iter().collect(),
        };
    }
    // What the plan permitted and is still not there. A cancel partway leaves
    // exactly this, and re-planning picks up only these.
    let missing: Vec<String> = plan
        .writes
        .iter()
        .filter(|label| present.get(label.as_str()) != wanted.get(label.as_str()).copied().as_ref())
        .cloned()
        .collect();
    if missing.is_empty() {
        ApplyVerdict::Complete
    } else {
        ApplyVerdict::Incomplete { missing }
    }
}
