//! ownership.rs — pure in-memory resource/file ownership scheduling
//! (C04 Scheduler, H06 role & write-boundary rules).
//!
//! Deterministic disjoint reservations over a caller-verified ready set (C03).
//! All inputs are pre-resolved by the caller: this module performs NO path
//! resolution against a real filesystem, NO symlink check, NO permission or
//! authorization decision, and NO execution. "Isolation" here is only a
//! caller-supplied proof token that is recorded and required — never verified.
//! std only, no dependencies, no I/O, no `unsafe`.

use std::collections::BTreeMap;

// ---------------------------------------------------------------------------
// Identities
// ---------------------------------------------------------------------------

/// Opaque actor id (writer or independent reviewer). Exact bytes preserved.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ActorId(pub String);

/// Opaque model id. A model name carries no authority (H06 경계).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ModelId(pub String);

/// An attempt: owning actor plus a monotonically increasing sequence.
/// A lower `seq` for the same task is a late/obsolete attempt.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Attempt {
    pub owner: ActorId,
    pub seq: u64,
}

/// Handle for a granted reservation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct ReservationId(pub u64);

// ---------------------------------------------------------------------------
// Resource keys
// ---------------------------------------------------------------------------

/// A pre-resolved write target, held as normalized path segments.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct PathKey(pub Vec<String>);

/// One unit of exclusive ownership.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum ResourceKey {
    /// Resolved write key (file or directory).
    Write(PathKey),
    /// Opaque shared-service / shared-store / lockfile key. Equality only.
    Service(String),
}

/// Which separators a stated platform spells a path with.
///
/// own3: the separator set is a *fact*, not an assumption. `NotObserved` folds
/// both, because the controller's rule for this kernel is that two writers
/// never reach one file on any platform, and folding a separator that is a
/// legal filename character elsewhere can only make two paths compare as one —
/// which defers a row rather than letting both writers in. The over-refusal is
/// named in the answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PathPlatform {
    /// Nobody stated it. Both separators, and say so.
    #[default]
    NotObserved,
    /// Observed POSIX: `/` only, and a backslash is an ordinary character.
    Unix,
    /// Observed Windows: `/` and `\` are both separators.
    Windows,
}

impl PathPlatform {
    fn is_separator(self, c: char) -> bool {
        match self {
            PathPlatform::Unix => c == '/',
            PathPlatform::NotObserved | PathPlatform::Windows => c == '/' || c == '\\',
        }
    }
}

/// Whether two keys name one resource, and if so whether anything but a fold
/// made them equal.
///
/// The distinction is the whole point of the controller's rule: refusing more
/// than strictly necessary is allowed, but the answer has to say when that is
/// what happened, so a user can tell a real overlap from "these two spellings
/// might be one file here".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Overlap {
    /// Two different resources.
    No,
    /// One resource however it is spelled.
    Same,
    /// One resource only because case was folded.
    OnlyUnderFold,
}

/// Caller-supplied alias table: `alias` prefix segments rewritten to `canon`,
/// plus the two path facts the fold rests on.
///
/// The caller proves the aliases and states the facts; this module never
/// inspects a real path, stats anything, or asks the host what it is running
/// on. Aliases are kept as the caller wrote them and split when they are used,
/// so a platform stated after an alias still governs it.
#[derive(Debug, Clone, Default)]
pub struct Normalizer {
    aliases: Vec<(String, String)>,
    platform: PathPlatform,
    /// Roots the caller says it **observed** to be case-sensitive, as raw
    /// strings. Only an observation lifts the fold, and only under that root.
    case_sensitive_roots: Vec<String>,
}

/// Whether two segments differ only by case, under the fold this module uses.
///
/// The fold is locale-independent Unicode, not ASCII. An ASCII-only
/// comparison cannot see `Ä` and `ä`, and reporting what it cannot see as
/// "two different resources" puts two writers onto one file on a
/// case-folding filesystem. A fold wider than the filesystem's over-reports,
/// and an over-report has a name — [`Overlap::OnlyUnderFold`], lifted by an
/// observed case-sensitive root. An under-report is silent.
///
/// It folds case only: a letter written as a base plus a combining mark is
/// refused earlier, by `split_claim`, because that is a different question.
fn folds_equal(a: &str, b: &str) -> bool {
    a == b || a.to_lowercase() == b.to_lowercase()
}

/// The marks that can make a **second spelling of one name**: those that are
/// the combining half of some canonical composition. A base letter followed
/// by one of these spells the same letter as a single composed scalar, and no
/// case fold can tell the two apart — so such a path is refused rather than
/// answered.
///
/// The property, not a short list of scripts: an accent list drawn from one
/// script answers a silent `No` for every other, which is the direction that
/// puts two writers onto one file. Nor is it every mark — a mark that
/// composes with nothing cannot produce a second spelling, and refusing those
/// would make whole scripts unclaimable to answer a question they never
/// raise.
///
/// Derived from the canonical decomposition table of Unicode 16.0.0: every
/// code point that appears as the second element of a two-element canonical
/// decomposition and is itself a mark. A later Unicode version can add to it;
/// the cases below name the shape, so a stale table shows up as a refusal
/// that stopped happening, not as a silent answer.
fn is_combining_mark(c: char) -> bool {
    const COMPOSING_MARKS: &[(u32, u32)] = &[
        (0x0300, 0x0304),
        (0x0306, 0x030C),
        (0x030F, 0x030F),
        (0x0311, 0x0311),
        (0x0313, 0x0314),
        (0x031B, 0x031B),
        (0x0323, 0x0328),
        (0x032D, 0x032E),
        (0x0330, 0x0331),
        (0x0338, 0x0338),
        (0x0342, 0x0342),
        (0x0345, 0x0345),
        (0x05B4, 0x05B4),
        (0x05B7, 0x05B9),
        (0x05BC, 0x05BC),
        (0x05BF, 0x05BF),
        (0x05C1, 0x05C2),
        (0x0653, 0x0655),
        (0x093C, 0x093C),
        (0x09BC, 0x09BC),
        (0x09BE, 0x09BE),
        (0x09D7, 0x09D7),
        (0x0A3C, 0x0A3C),
        (0x0B3C, 0x0B3C),
        (0x0B3E, 0x0B3E),
        (0x0B56, 0x0B57),
        (0x0BBE, 0x0BBE),
        (0x0BD7, 0x0BD7),
        (0x0C56, 0x0C56),
        (0x0CC2, 0x0CC2),
        (0x0CD5, 0x0CD6),
        (0x0D3E, 0x0D3E),
        (0x0D57, 0x0D57),
        (0x0DCA, 0x0DCA),
        (0x0DCF, 0x0DCF),
        (0x0DDF, 0x0DDF),
        (0x0F72, 0x0F72),
        (0x0F74, 0x0F74),
        (0x0F80, 0x0F80),
        (0x0FB5, 0x0FB5),
        (0x0FB7, 0x0FB7),
        (0x102E, 0x102E),
        (0x1B35, 0x1B35),
        (0x3099, 0x309A),
        (0x110BA, 0x110BA),
        (0x11127, 0x11127),
        (0x1133E, 0x1133E),
        (0x11357, 0x11357),
        (0x113B8, 0x113B8),
        (0x113BB, 0x113BB),
        (0x113C2, 0x113C2),
        (0x113C9, 0x113C9),
        (0x114B0, 0x114B0),
        (0x114BA, 0x114BA),
        (0x114BD, 0x114BD),
        (0x115AF, 0x115AF),
        (0x11930, 0x11930),
        (0x1611E, 0x16120),
        (0x16129, 0x16129),
        (0x1D165, 0x1D165),
        (0x1D16E, 0x1D172),
    ];
    let c = c as u32;
    COMPOSING_MARKS
        .binary_search_by(|&(lo, hi)| {
            if c < lo {
                std::cmp::Ordering::Greater
            } else if c > hi {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Equal
            }
        })
        .is_ok()
}

impl Normalizer {
    pub fn new() -> Self {
        Normalizer::default()
    }

    /// Declare that `alias` denotes the same pre-resolved location as `canon`.
    pub fn with_alias(mut self, alias: &str, canon: &str) -> Self {
        self.aliases.push((alias.to_string(), canon.to_string()));
        self
    }

    /// State the platform whose separators these paths are spelled with.
    #[must_use]
    pub fn with_platform(mut self, platform: PathPlatform) -> Self {
        self.platform = platform;
        self
    }

    /// State a root **observed** to live on a case-sensitive filesystem, which
    /// lifts the case fold for that root and nothing else. An unstated or
    /// unobserved root folds.
    #[must_use]
    pub fn with_case_sensitive_root(mut self, root: &str) -> Self {
        self.case_sensitive_roots.push(root.to_string());
        self
    }

    /// Whether this key sits under a root the caller observed to be
    /// case-sensitive. Compared **folded**: a root stated as `B` is the same
    /// root as `b` on the systems where the question even arises, and reading
    /// the fact itself case-sensitively would be the same bug one level up.
    fn case_sensitive(&self, key: &PathKey) -> bool {
        self.case_sensitive_roots.iter().any(|root| {
            let root = self.split(root);
            !root.is_empty()
                && key.0.len() >= root.len()
                && key.0[..root.len()]
                    .iter()
                    .zip(root.iter())
                    .all(|(a, b)| folds_equal(a, b))
        })
    }

    /// Whether two keys name one resource, under this normalizer's facts.
    ///
    /// Equal, or one a directory ancestor of the other (C04). The fold is
    /// lifted only when **both** keys are under a root observed to be
    /// case-sensitive: one key under such a root and one outside it is still
    /// folded, because the two statements do not agree about the same place.
    #[must_use]
    pub fn overlap(&self, a: &PathKey, b: &PathKey) -> Overlap {
        let n = a.0.len().min(b.0.len());
        let exact = a.0[..n] == b.0[..n];
        if exact {
            return Overlap::Same;
        }
        if self.case_sensitive(a) && self.case_sensitive(b) {
            return Overlap::No;
        }
        let folded = a.0[..n]
            .iter()
            .zip(b.0[..n].iter())
            .all(|(x, y)| folds_equal(x, y));
        if folded {
            Overlap::OnlyUnderFold
        } else {
            Overlap::No
        }
    }

    /// Whether two resource keys contend, and whether only a fold made them so.
    #[must_use]
    pub fn conflict(&self, a: &ResourceKey, b: &ResourceKey) -> Overlap {
        match (a, b) {
            (ResourceKey::Write(x), ResourceKey::Write(y)) => self.overlap(x, y),
            // A service name is a name, not a path: no separators, no fold.
            (ResourceKey::Service(x), ResourceKey::Service(y)) if x == y => Overlap::Same,
            _ => Overlap::No,
        }
    }

    fn split(&self, raw: &str) -> Vec<String> {
        raw.split(|c| self.platform.is_separator(c))
            .filter(|s| !s.is_empty() && *s != ".")
            .map(|s| s.to_string())
            .collect()
    }

    fn split_claim(&self, raw: &str) -> Result<Vec<String>, AliasFault> {
        let segs = self.split(raw);
        if segs.iter().any(|s| s == "..") {
            return Err(AliasFault::NotNormalised);
        }
        // A combining mark means the same letter is written as a base plus a
        // mark, and a filesystem storing the composed form hands back the
        // same file for either spelling. The case fold below does not decide
        // that question — it folds case, not normalisation — so the claim is
        // refused by name rather than answered as a second resource.
        if segs.iter().any(|s| s.chars().any(is_combining_mark)) {
            return Err(AliasFault::NotNormalised);
        }
        Ok(segs)
    }

    /// Normalize a pre-resolved raw path into comparable segments, applying
    /// declared aliases **to closure**. Deterministic, no I/O.
    ///
    /// own2 (Wave24Review a): this applied the first matching alias once and
    /// returned, so `a -> b` and `b -> c` left `a/f` at `[b,f]` while `b/f`
    /// went to `[c,f]` — one file by the caller's own declaration, two keys,
    /// and both rows scheduled. Rewriting is repeated until no alias matches,
    /// which is what "denotes the same location" has to mean if it is to be
    /// transitive.
    ///
    /// `Err` is a **malformed declaration**, never a loop and never a silent
    /// stop at some arbitrary depth: see [`AliasFault`].
    pub fn normalize(&self, raw: &str) -> Result<PathKey, AliasFault> {
        let mut segs = self.split_claim(raw)?;
        // One rewrite per alias at most. A chain of n declarations needs at
        // most n steps, so anything beyond that is a cycle rather than a long
        // chain, and is reported as one instead of being cut short.
        let budget = self.aliases.len();
        for _ in 0..=budget {
            let mut rewritten = false;
            for (alias, canon) in &self.aliases {
                let alias = self.split(alias);
                // own3 (Wave26bReview): the prefix was matched with `==` on
                // segment slices while `overlaps` folded ASCII case, so `A/f`
                // matched no alias, kept the key `[A,f]`, and did not overlap
                // `[b,f]` — two writers on one file, by the caller's own
                // declaration. The prefix is matched under the *same* fold the
                // comparison uses: folded unless the claim sits under a root
                // the caller observed to be case-sensitive.
                let folded = !self.case_sensitive(&PathKey(segs.clone()));
                let hit = !alias.is_empty()
                    && segs.len() >= alias.len()
                    && segs[..alias.len()]
                        .iter()
                        .zip(alias.iter())
                        .all(|(have, want)| {
                            if folded {
                                folds_equal(have, want)
                            } else {
                                have == want
                            }
                        });
                if hit {
                    let mut out = self.split(canon);
                    out.extend_from_slice(&segs[alias.len()..]);
                    segs = out;
                    rewritten = true;
                    break;
                }
            }
            if !rewritten {
                return Ok(PathKey(segs));
            }
        }
        Err(AliasFault::Cycle)
    }
}

/// Why a declared path could not be turned into a comparable key.
///
/// Both arms are the caller's declaration being wrong, which is a thing to say
/// rather than to work around: guessing what a traversing path or a looping
/// alias table meant is exactly how two writers end up on one file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AliasFault {
    /// The alias table rewrites forever: `a -> b` and `b -> a`, or longer.
    Cycle,
    /// The path holds a `..` segment, so it is not pre-resolved. Two spellings
    /// of one file (`b/x` and `a/../b/x`) compare as different keys, so such a
    /// path cannot be a claim at all.
    NotNormalised,
}

impl PathKey {
    /// Same resource when equal or when one is a directory ancestor of the
    /// other (C04: directory/child nesting is the same resource), **with no
    /// fold at all**.
    ///
    /// own3: the fold moved to [`Normalizer::overlap`], because it depends on
    /// facts the caller states — which separators a path is spelled with, and
    /// whether a root was observed to be case-sensitive — and because the
    /// alias prefix has to be matched under the very same fold (it was not,
    /// and `A/f` then kept a key that overlapped nothing: Wave26bReview).
    /// This method is the exact question, kept for callers that have no facts
    /// to apply and want nothing applied for them.
    #[must_use]
    pub fn overlaps_exactly(&self, other: &PathKey) -> bool {
        let n = self.0.len().min(other.0.len());
        self.0[..n] == other.0[..n]
    }
}

// ---------------------------------------------------------------------------
// Isolation proof (caller supplied, never verified here)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IsolationProof {
    /// Caller asserts enforced isolation and names its evidence.
    Proven { evidence: String },
    /// A plain worktree/checkout separation. C04 경계: NOT a security boundary.
    WorktreeOnly,
    /// No proof available.
    Unverified,
}

// ---------------------------------------------------------------------------
// Requests, grants, deferrals
// ---------------------------------------------------------------------------

/// One ready task asking for an exclusive ownership scope.
#[derive(Debug, Clone)]
pub struct ReservationRequest {
    pub task_id: String,
    pub attempt: Attempt,
    pub writer: ActorId,
    /// Independent reviewer (H06). Must differ from `writer`.
    pub reviewer: ActorId,
    pub model: ModelId,
    /// Pre-resolved write targets (raw, normalized on intake).
    pub writes: Vec<String>,
    /// Opaque shared-service keys.
    pub services: Vec<String>,
    pub isolation: IsolationProof,
}

/// Why a ready task was not assigned, and what would resume it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeferReason {
    /// Directory/child overlap, path alias, or shared service already owned.
    ResourceHeld {
        key: ResourceKey,
        holder_task: String,
        /// own3: the two keys are one resource **only** because case was
        /// folded. The controller's rule allows the over-refusal; this field
        /// is how the answer names it, so a user can tell it from a real
        /// overlap.
        only_under_fold: bool,
    },
    /// Isolation enforcement not proven by the caller.
    IsolationNotProven { detail: &'static str },
    /// H06-X: author and independent reviewer are the same actor.
    ReviewerIsAuthor { actor: ActorId },
    /// Model not present in the capacity table.
    UnsupportedModel { model: ModelId },
    /// Model present but its explicit capacity is exhausted.
    OverCapacity { model: ModelId, limit: usize },
    /// H06-C: this reservation stopped holding its scope — its writer was
    /// described without write permission — and a rival was granted an
    /// overlapping target in the meantime. It may hold again only by being
    /// re-admitted against the current holders, and until then it waits and
    /// may not deliver. Naming the rival is what makes the wait actionable.
    NotReadmitted {
        holder_task: String,
        key: ResourceKey,
    },
    /// H06-B: the trusted controller has described this task's writer, and the
    /// description does not permit it to write. The task waits for a writer
    /// that may; independent work is unaffected, and the scope this task would
    /// have taken is not held against anyone.
    WriterNotPermitted { actor: ActorId, role: Role },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Deferred {
    pub task_id: String,
    pub reason: DeferReason,
    /// Human-readable resume condition. No time-based retry is implied.
    pub resume_when: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReservationState {
    Reserved,
    Started,
    Released,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reservation {
    pub id: ReservationId,
    pub task_id: String,
    pub attempt: Attempt,
    pub writer: ActorId,
    pub reviewer: ActorId,
    pub model: ModelId,
    /// The exclusive scope owned by this reservation.
    pub scope: Vec<ResourceKey>,
    pub state: ReservationState,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ScheduleOutcome {
    pub granted: Vec<Reservation>,
    pub deferred: Vec<Deferred>,
}

/// Errors for post-grant transitions (C04-R, H06-R).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OwnershipError {
    /// C04-R: nothing is released for a reservation we never granted.
    UnknownReservation(ReservationId),
    /// C04-R: only a confirmed-unstarted reservation may be rolled back.
    AlreadyStarted(ReservationId),
    AlreadyReleased(ReservationId),
    /// H06-R: a late obsolete attempt must not overwrite the current plan.
    StaleAttempt {
        held: Attempt,
        offered: Attempt,
    },
    /// H06-X: a handoff may not make the author its own reviewer.
    ReviewerIsAuthor {
        actor: ActorId,
    },
    /// Wave7 B1: a reservation that stood down and has not been re-admitted
    /// may not start either. Starting would make it a holder again — blocking
    /// fresh rivals — while removing it from `waiting()`, so it would block
    /// silently and could not be asked about. Names the rival it waits on.
    NotReadmitted {
        holder_task: String,
        key: ResourceKey,
    },
}

/// Explicit per-model capacity. There is no built-in parallelism constant:
/// concurrency is exactly what the caller's measured capacity allows
/// (C04 경계: "근거 없는 고정 병렬 수를 만들지 않는다").
#[derive(Debug, Clone, Default)]
pub struct Capacity {
    per_model: BTreeMap<String, usize>,
}

impl Capacity {
    pub fn new() -> Self {
        Capacity {
            per_model: BTreeMap::new(),
        }
    }

    pub fn with_model(mut self, model: &str, limit: usize) -> Self {
        self.per_model.insert(model.to_string(), limit);
        self
    }

    fn limit_of(&self, model: &ModelId) -> Option<usize> {
        self.per_model.get(&model.0).copied()
    }
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct Scheduler {
    normalizer: Normalizer,
    capacity: Capacity,
    next_id: u64,
    live: Vec<Reservation>,
    /// Explicit per-actor permissions, supplied by a trusted controller. Empty
    /// until one is, and an empty table permits nothing — it does not default
    /// to allowing everything.
    capabilities: BTreeMap<String, ActorCapability>,
    /// The current delivery per reservation, if any.
    delivered: BTreeMap<u64, Delivery>,
    /// Everything that no longer holds, per reservation. Append-only.
    differences: BTreeMap<u64, Vec<StaleDifference>>,
    /// Reservations that stopped holding their scope and have not been
    /// re-admitted since. One of these may hold again only by being re-admitted
    /// against the current holders — so re-qualifying its writer, or handing it
    /// to a permitted one, does not by itself give the scope back.
    ///
    /// **Wave11 B1: an entry is removed the moment the reservation is
    /// re-admitted**, by [`Scheduler::settle_readmissions`], which is why a
    /// re-admitted reservation is visible to everyone else as the holder it has
    /// become. It is *not* append-only: that was the defect. Standing down is
    /// still a fact about the past, but this set records only the ones for whom
    /// it is still true, and a fresh stand-down puts an id back.
    stood_down: std::collections::BTreeSet<u64>,
}

impl Scheduler {
    pub fn new(normalizer: Normalizer, capacity: Capacity) -> Self {
        Scheduler {
            normalizer,
            capacity,
            next_id: 1,
            live: Vec::new(),
            capabilities: BTreeMap::new(),
            delivered: BTreeMap::new(),
            differences: BTreeMap::new(),
            stood_down: std::collections::BTreeSet::new(),
        }
    }

    pub fn reservations(&self) -> &[Reservation] {
        &self.live
    }

    /// The comparable key for one declared write.
    ///
    /// own2: a declaration this module cannot resolve — a `..` segment, or an
    /// alias table that rewrites forever — keys as the **empty** path, which
    /// `PathKey::overlaps` makes overlap every write. That is the conservative
    /// reading and the only safe one here: a path whose meaning is unknown
    /// cannot be shown to be a *different* file from anything, so it is never
    /// placed alongside another writer. It is deliberately not silently
    /// distinct, which is what made `b/x` and `a/../b/x` two claims.
    ///
    /// A JSON caller never reaches this: the boundary refuses the row by name
    /// (`schedule-decide/invalid-write-path`, `schedule-decide/alias-cycle`)
    /// before the scheduler is asked. This is the floor under in-crate callers.
    fn key_of(&self, raw: &str) -> PathKey {
        self.normalizer
            .normalize(raw)
            .unwrap_or(PathKey(Vec::new()))
    }

    fn scope_of(&self, req: &ReservationRequest) -> Vec<ResourceKey> {
        let mut scope: Vec<ResourceKey> = req
            .writes
            .iter()
            .map(|w| ResourceKey::Write(self.key_of(w)))
            .collect();
        scope.extend(req.services.iter().cloned().map(ResourceKey::Service));
        scope.sort();
        scope.dedup();
        scope
    }

    fn active(&self) -> impl Iterator<Item = &Reservation> {
        self.live
            .iter()
            .filter(|r| r.state != ReservationState::Released)
    }

    /// First already-owned key that collides with `scope`, scanning live
    /// reservations then the sorted scope — deterministic for a fixed input.
    fn first_conflict(&self, scope: &[ResourceKey]) -> Option<(ResourceKey, String, bool)> {
        for held in self.active().filter(|r| self.holds_scope(r)) {
            for hk in &held.scope {
                for want in scope {
                    match self.normalizer.conflict(hk, want) {
                        Overlap::No => {}
                        Overlap::Same => {
                            return Some((hk.clone(), held.task_id.clone(), false));
                        }
                        Overlap::OnlyUnderFold => {
                            return Some((hk.clone(), held.task_id.clone(), true));
                        }
                    }
                }
            }
        }
        None
    }

    /// The role a recorded capability names when it does **not** permit this
    /// actor to write. `None` means either "permitted" or "not described yet":
    /// an actor the controller has said nothing about keeps the original
    /// behaviour, because silence is not a statement that it may never write.
    fn unqualified(&self, actor: &ActorId) -> Option<Role> {
        let capability = self.capabilities.get(&actor.0)?;
        (!capability.may_write).then_some(capability.role)
    }

    /// Whether this reservation's scope counts against another task.
    ///
    /// H06-B: a reservation whose writer the controller has described as
    /// unable to write can never deliver, so holding its scope against a rival
    /// would wait on a condition that holder can never satisfy. It stops being
    /// a holder — but **only** while it is still untouched: one that has
    /// started, or that already carries a delivery, keeps its scope exactly as
    /// before, and nothing is ever released automatically.
    ///
    /// A reservation whose writer the controller has **never described keeps
    /// holding**: silence is not a statement that an actor may never write, so
    /// nothing here stands it down, and a rival may wait on it indefinitely.
    /// Releasing such a reservation, or describing its writer either way, is
    /// the controller's duty — this module will not guess it.
    ///
    /// H06-C: standing down is permanent as a fact. Once a reservation has
    /// stopped holding, re-qualifying its writer or handing it to a permitted
    /// one does **not** hand the scope back: it holds again only while nothing
    /// else holds an overlapping target, which is re-checked on every
    /// question. Two live reservations therefore never both hold — or deliver
    /// into — overlapping targets.
    fn holds_scope(&self, r: &Reservation) -> bool {
        if r.state != ReservationState::Reserved || self.delivered.contains_key(&r.id.0) {
            return true;
        }
        if self.unqualified(&r.writer).is_some() {
            return false;
        }
        // H06-C. It has stopped holding once, so it holds again only if
        // nothing was granted over it in the meantime. Re-qualifying its
        // writer — by `authorize` or by `handoff` — is not by itself a
        // re-admission, and this is re-evaluated every time it is asked.
        self.readmission_blocker(r).is_none()
    }

    /// The first overlapping target held by a rival that never stood down.
    ///
    /// A stood-down or unqualified rival is skipped here, but **only while it
    /// is untouched** — still `Reserved` and carrying no delivery, which is
    /// exactly what [`Scheduler::holds_scope`] means by having stopped holding.
    ///
    /// Skipping an untouched one is deliberate: a stood-down rival consulted
    /// here would make the relation symmetric and two of them would each read
    /// the other as a holder and wait forever (they are weighed instead by
    /// [`Scheduler::readmission_blocker`], asymmetrically), and an unqualified
    /// untouched rival can never deliver, so holding its scope against someone
    /// would wait on a condition it cannot satisfy (Wave7 fix A).
    ///
    /// Skipping a *touched* one was wrong, and was two further ways into the
    /// double-owner state, both found by the bounded exhaustive search below:
    ///
    /// - deliver into a target and then describe that writer report-only, and a
    ///   rival that stood down earlier reads the target as free and is
    ///   re-admitted over a delivery that is still live;
    /// - stand two rivals over one target down, and each skips the other, so
    ///   both pass the start gate and both hold it as `Started`.
    ///
    /// One that has started, or has already delivered, keeps its scope whatever
    /// its writer may now do — so it blocks here, as it already did in
    /// `holds_scope`. The two predicates now answer the same question the same
    /// way, which is what the defect was: they did not.
    fn blocked_by_holder(&self, r: &Reservation) -> Option<(String, ResourceKey)> {
        for other in self.live.iter() {
            if other.id == r.id || other.state == ReservationState::Released {
                continue;
            }
            // Both skips are conditional on the same thing, and on exactly what
            // `holds_scope` means by no longer holding: **untouched**.
            let untouched = other.state == ReservationState::Reserved
                && !self.delivered.contains_key(&other.id.0);
            let skip =
                self.stood_down.contains(&other.id.0) || self.unqualified(&other.writer).is_some();
            if untouched && skip {
                continue;
            }
            for theirs in &other.scope {
                for mine in &r.scope {
                    if self.normalizer.conflict(theirs, mine) != Overlap::No {
                        return Some((other.task_id.clone(), theirs.clone()));
                    }
                }
            }
        }
        None
    }

    /// The rival that stands between a stood-down reservation and its scope,
    /// if there is one.
    ///
    /// Two questions, in order. First: does a rival that never stood down hold
    /// an overlapping target? Then that rival blocks, as it always did.
    ///
    /// Second, and this is Wave7 B1: when nothing holds, several stood-down
    /// reservations may be contending for the same free target at once, and
    /// re-admitting all of them would restore the double-owner state H06-B
    /// forbids, one step later. **At most one is re-admitted**, and the rule
    /// is the lowest reservation id — ids are assigned in admission order and
    /// never change, so the rule is total over any set, stable across every
    /// call, and the same for every member of the set. The others are blocked
    /// *by the one that was re-admitted*, by name, and take their turn when it
    /// releases or delivers.
    ///
    /// It cannot deadlock: "blocks" points strictly from a higher id to a
    /// lower one, so the relation is acyclic and the lowest member of any set
    /// is always unblocked. It cannot starve by the rule itself: the winner is
    /// a live reservation like any other, and when it stops holding the next
    /// id takes the target — the order is a queue, not a permanent loss.
    ///
    /// `None` means either "never stood down" or "re-admitted".
    fn readmission_blocker(&self, r: &Reservation) -> Option<(String, ResourceKey)> {
        if !self.stood_down.contains(&r.id.0) {
            return None;
        }
        if let Some(held) = self.blocked_by_holder(r) {
            return Some(held);
        }
        // Nothing holds. The earliest-admitted contender that is itself
        // unblocked takes the target; everyone later waits on it.
        let mut winner: Option<(&Reservation, &ResourceKey)> = None;
        for other in self.live.iter() {
            if other.id.0 >= r.id.0 || other.state == ReservationState::Released {
                continue;
            }
            if !self.stood_down.contains(&other.id.0) || self.unqualified(&other.writer).is_some() {
                continue;
            }
            if self.blocked_by_holder(other).is_some() {
                continue;
            }
            for theirs in &other.scope {
                for mine in &r.scope {
                    if self.normalizer.conflict(theirs, mine) != Overlap::No
                        && winner.is_none_or(|(held, _)| other.id.0 < held.id.0)
                    {
                        winner = Some((other, theirs));
                    }
                }
            }
        }
        winner.map(|(other, key)| (other.task_id.clone(), key.clone()))
    }

    /// Write down every re-admission the current state allows, lowest id first.
    ///
    /// **Wave11 B1.** Re-admission used to be recomputed on every question, and
    /// two answers to the same question could then disagree about who holds a
    /// target. With A `{x,y}` (id 1), holder H `{x}` (id 2) and B `{y}` (id 3)
    /// all stood down but A blocked by H: B's only lower contender, A, is
    /// skipped for being blocked, so B is re-admitted over `y`. H then
    /// releases, and A — reading B as *stood down* rather than as the holder it
    /// became — finds no blocker and no contender and is re-admitted over `y`
    /// too. Two live reservations, one target.
    ///
    /// So a re-admission is a **record**: the moment the scheduler answers that
    /// a stood-down reservation holds again, its `stood_down` entry is cleared
    /// and it is an ordinary holder that `blocked_by_holder` — and therefore
    /// every later question, by anyone — sees.
    ///
    /// **When the record is made: at the question, implemented as a settle pass
    /// at the end of every state change.** Not at start and not at delivery,
    /// for a reason the B1 trace shows: the whole defect is that *another*
    /// reservation's question read a stale answer, so the record has to exist
    /// before anyone asks, not when the re-admitted one gets round to acting.
    /// Recording at delivery would leave a reservation that was re-admitted and
    /// has not yet delivered invisible, and a release in that window would admit
    /// a second one over the same target — B1 again, one step further out. A
    /// state change is the only thing that can alter the answer, so settling
    /// there makes the record exact, and leaves every `&self` query a pure read:
    /// asking never changes who holds anything, and the answer does not depend
    /// on who asks first.
    ///
    /// **What un-makes it:** a release ([`Scheduler::release_unstarted`], or a
    /// reservation leaving the live set), which drops the holder and lets the
    /// next id settle in on the following pass; and a fresh stand-down, which
    /// puts the id back into `stood_down` exactly as the first one did. Nothing
    /// else does — in particular re-qualifying a writer still does not hand the
    /// scope back, it only makes the holder-free case askable again.
    ///
    /// Lowest id first keeps the Wave7 rule intact, and the pass repeats to a
    /// fixpoint because promoting one reservation changes what the others see.
    /// It terminates: every round removes one entry from `stood_down`.
    fn settle_readmissions(&mut self) {
        loop {
            // By id, not by position in `live`: the rule is admission order,
            // and it must not depend on how the live set happens to be stored.
            let promoted = self
                .live
                .iter()
                .filter(|r| {
                    self.stood_down.contains(&r.id.0)
                        && r.state != ReservationState::Released
                        && self.unqualified(&r.writer).is_none()
                        && self.readmission_blocker(r).is_none()
                })
                .map(|r| r.id.0)
                .min();
            match promoted {
                Some(id) => {
                    self.stood_down.remove(&id);
                }
                None => return,
            }
        }
    }

    fn admit(&self, req: &ReservationRequest, scope: &[ResourceKey]) -> Option<DeferReason> {
        if req.writer == req.reviewer {
            return Some(DeferReason::ReviewerIsAuthor {
                actor: req.writer.clone(),
            });
        }
        match req.isolation {
            IsolationProof::Unverified => {
                return Some(DeferReason::IsolationNotProven {
                    detail: "no isolation proof supplied",
                })
            }
            IsolationProof::WorktreeOnly => {
                return Some(DeferReason::IsolationNotProven {
                    detail: "worktree separation is not an enforced boundary",
                })
            }
            IsolationProof::Proven { .. } => {}
        }
        let limit = match self.capacity.limit_of(&req.model) {
            Some(l) => l,
            None => {
                return Some(DeferReason::UnsupportedModel {
                    model: req.model.clone(),
                })
            }
        };
        if self.active().filter(|r| r.model == req.model).count() >= limit {
            return Some(DeferReason::OverCapacity {
                model: req.model.clone(),
                limit,
            });
        }
        if let Some(role) = self.unqualified(&req.writer) {
            // H06-B: this task waits, and takes no scope with it.
            return Some(DeferReason::WriterNotPermitted {
                actor: req.writer.clone(),
                role,
            });
        }
        self.first_conflict(scope)
            .map(
                |(key, holder_task, only_under_fold)| DeferReason::ResourceHeld {
                    key,
                    holder_task,
                    only_under_fold,
                },
            )
    }

    /// Assign exclusive, pairwise-disjoint ownership scopes over a
    /// caller-verified ready set, in the given order. Every unassigned task
    /// carries an explicit deferred reason and resume condition.
    pub fn schedule(&mut self, ready: &[ReservationRequest]) -> ScheduleOutcome {
        let mut out = ScheduleOutcome::default();
        for req in ready {
            let scope = self.scope_of(req);
            if let Some(reason) = self.admit(req, &scope) {
                out.deferred.push(Deferred {
                    task_id: req.task_id.clone(),
                    resume_when: resume_condition(&reason),
                    reason,
                });
                continue;
            }
            let res = Reservation {
                id: ReservationId(self.next_id),
                task_id: req.task_id.clone(),
                attempt: req.attempt.clone(),
                writer: req.writer.clone(),
                reviewer: req.reviewer.clone(),
                model: req.model.clone(),
                scope,
                state: ReservationState::Reserved,
            };
            self.next_id += 1;
            self.live.push(res.clone());
            out.granted.push(res);
        }
        self.settle_readmissions();
        out
    }

    fn checked(
        &mut self,
        id: ReservationId,
        attempt: &Attempt,
    ) -> Result<&mut Reservation, OwnershipError> {
        // H06-R: a transition offered by an obsolete attempt is refused *and*
        // kept as a difference, so "a former owner reported in after the
        // handoff" is recorded rather than silently dropped. Taken before the
        // mutable borrow below, and it changes no current state.
        let stale = self
            .live
            .iter()
            .find(|r| r.id == id)
            .map(|r| r.attempt.clone())
            .filter(|held| held != attempt);
        if let Some(held) = stale {
            self.differences
                .entry(id.0)
                .or_default()
                .push(StaleDifference {
                    attempt: attempt.clone(),
                    actor: attempt.owner.clone(),
                    digest: None,
                    target: None,
                    note: "reported a transition under an attempt that no longer holds",
                });
            return Err(OwnershipError::StaleAttempt {
                held,
                offered: attempt.clone(),
            });
        }
        let r = self
            .live
            .iter_mut()
            .find(|r| r.id == id)
            .ok_or(OwnershipError::UnknownReservation(id))?;
        if r.state == ReservationState::Released {
            return Err(OwnershipError::AlreadyReleased(id));
        }
        Ok(r)
    }

    /// Record that the bound attempt actually started. A late obsolete
    /// attempt cannot take over (H06-R).
    ///
    /// Wave7 B1: starting is gated by the same re-admission rule as
    /// delivering. `holds_scope` is unconditionally true for any state other
    /// than `Reserved`, so a stood-down reservation that started would count
    /// as a holder against fresh rivals while dropping out of `waiting()`,
    /// which filters on that same predicate — silently blocking, and
    /// unaskable. It is refused instead, naming the rival it waits on.
    pub fn mark_started(
        &mut self,
        id: ReservationId,
        attempt: &Attempt,
    ) -> Result<(), OwnershipError> {
        self.checked(id, attempt)?;
        let blocker = self
            .live
            .iter()
            .find(|r| r.id == id)
            .and_then(|r| self.readmission_blocker(r));
        if let Some((holder_task, key)) = blocker {
            return Err(OwnershipError::NotReadmitted { holder_task, key });
        }
        self.checked(id, attempt)?.state = ReservationState::Started;
        Ok(())
    }

    /// C04-R rollback: release ONLY a reservation confirmed unstarted, and
    /// only for the attempt that holds it. Returns the freed scope.
    pub fn release_unstarted(
        &mut self,
        id: ReservationId,
        attempt: &Attempt,
    ) -> Result<Vec<ResourceKey>, OwnershipError> {
        let r = self.checked(id, attempt)?;
        if r.state == ReservationState::Started {
            return Err(OwnershipError::AlreadyStarted(id));
        }
        r.state = ReservationState::Released;
        let freed = r.scope.clone();
        // A release is one of the two things that un-make a re-admission
        // record: the target it held is free, so the next id may settle in.
        self.settle_readmissions();
        Ok(freed)
    }

    /// Transfer a live reservation to a new writer/reviewer under a strictly
    /// newer attempt (H06 상태와 복구). The owned scope is unchanged — a
    /// handoff never widens authority.
    pub fn handoff(
        &mut self,
        id: ReservationId,
        writer: ActorId,
        reviewer: ActorId,
        attempt: Attempt,
    ) -> Result<(), OwnershipError> {
        if writer == reviewer {
            return Err(OwnershipError::ReviewerIsAuthor { actor: writer });
        }
        let r = self
            .live
            .iter_mut()
            .find(|r| r.id == id)
            .ok_or(OwnershipError::UnknownReservation(id))?;
        if r.state == ReservationState::Released {
            return Err(OwnershipError::AlreadyReleased(id));
        }
        if attempt.seq <= r.attempt.seq {
            return Err(OwnershipError::StaleAttempt {
                held: r.attempt.clone(),
                offered: attempt,
            });
        }
        let former_attempt = r.attempt.clone();
        let former_writer = r.writer.clone();
        r.writer = writer;
        r.reviewer = reviewer;
        r.attempt = attempt;

        // H06-R. The former owner does not vanish: it is kept as a difference,
        // together with anything it had delivered, so a late result from it has
        // something to be preserved *against*. The new owner starts from no
        // acceptance at all — a fresh one is required, never inherited.
        let former_delivery = self.delivered.remove(&id.0);
        let entry = self.differences.entry(id.0).or_default();
        if let Some(previous) = former_delivery {
            entry.push(StaleDifference {
                attempt: previous.attempt,
                actor: previous.actor,
                digest: Some(previous.digest),
                target: Some(previous.target),
                note: "delivered before a handoff; superseded, not current",
            });
        }
        entry.push(StaleDifference {
            attempt: former_attempt,
            actor: former_writer,
            digest: None,
            target: None,
            note: "former owner, handed off to a newer attempt",
        });
        self.settle_readmissions();
        Ok(())
    }

    // -- role delivery (H06) ------------------------------------------------

    /// Record what a trusted controller has explicitly permitted one actor to
    /// do. This is the only way any permission enters this module; a role
    /// label, a model name and a reservation all grant nothing by themselves.
    pub fn authorize(&mut self, capability: ActorCapability) -> Result<(), DeliveryError> {
        if capability.actor.0.trim().is_empty() {
            return Err(DeliveryError::EmptyIdentity);
        }
        let actor = capability.actor.clone();
        let permits_write = capability.may_write;
        self.capabilities.insert(actor.0.clone(), capability);
        if !permits_write {
            // H06-C: every untouched reservation this actor writes for stops
            // holding now, and that fact is permanent — it may hold again only
            // by being re-admitted against whoever takes the scope next.
            let standing_down: Vec<u64> = self
                .live
                .iter()
                .filter(|r| {
                    r.writer == actor
                        && r.state == ReservationState::Reserved
                        && !self.delivered.contains_key(&r.id.0)
                })
                .map(|r| r.id.0)
                .collect();
            self.stood_down.extend(standing_down);
        }
        // Both directions settle here. Standing an actor's reservations down
        // frees whatever they held, so another stood-down id may now be
        // re-admitted; re-qualifying a writer makes its reservations askable
        // again — which is not the same as handing the scope back, since the
        // pass still refuses anyone a holder or a lower contender blocks.
        self.settle_readmissions();
        Ok(())
    }

    fn capability(&self, actor: &ActorId) -> Result<&ActorCapability, DeliveryError> {
        if actor.0.trim().is_empty() {
            return Err(DeliveryError::EmptyIdentity);
        }
        self.capabilities
            .get(&actor.0)
            .ok_or_else(|| DeliveryError::UnknownActor(actor.clone()))
    }

    fn held(&self, id: ReservationId) -> Result<&Reservation, DeliveryError> {
        let r = self
            .live
            .iter()
            .find(|r| r.id == id)
            .ok_or(DeliveryError::UnknownReservation(id))?;
        if r.state == ReservationState::Released {
            return Err(DeliveryError::ReleasedReservation(id));
        }
        Ok(r)
    }

    /// What the current owner has delivered for this reservation, if anything.
    pub fn delivery(&self, id: ReservationId) -> Option<&Delivery> {
        self.delivered.get(&id.0)
    }

    /// The live reservations whose task is **waiting** rather than working:
    /// the controller has described their writer as unable to write, so they
    /// hold their scope against nobody and need a permitted writer before they
    /// can proceed. Each carries the same typed reason and resume condition a
    /// deferral from `schedule` would.
    ///
    /// Nothing here is released, cancelled or rewritten by asking: a waiting
    /// reservation keeps its id, its scope and its attempt, and a reservation
    /// that has started or already delivered never appears in this list.
    pub fn waiting(&self) -> Vec<Deferred> {
        self.live
            .iter()
            .filter(|r| r.state != ReservationState::Released && !self.holds_scope(r))
            .filter_map(|r| {
                // Two different waits, each with its own reason: the writer is
                // not permitted, or it is but a rival took the scope while it
                // stood down and it has not been re-admitted.
                let reason = match self.unqualified(&r.writer) {
                    Some(role) => DeferReason::WriterNotPermitted {
                        actor: r.writer.clone(),
                        role,
                    },
                    None => {
                        let (holder_task, key) = self.readmission_blocker(r)?;
                        DeferReason::NotReadmitted { holder_task, key }
                    }
                };
                Some(Deferred {
                    task_id: r.task_id.clone(),
                    resume_when: resume_condition(&reason),
                    reason,
                })
            })
            .collect()
    }

    /// Everything kept as explicitly stale for this reservation, oldest first.
    /// Never empty after a handoff, and never consulted as current state.
    pub fn differences(&self, id: ReservationId) -> &[StaleDifference] {
        self.differences
            .get(&id.0)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    /// Record the artifact this reservation's **current** owner produced, for
    /// one target the reservation actually owns.
    ///
    /// Refused, and nothing recorded, when: the actor was never authorized to
    /// write; it is not the current writer; the attempt no longer holds the
    /// scope (kept as a difference instead); or the target lies outside the
    /// owned scope. Delivering again replaces nothing once accepted.
    pub fn deliver(
        &mut self,
        id: ReservationId,
        attempt: &Attempt,
        actor: &ActorId,
        target: &str,
        digest: ArtifactDigest,
    ) -> Result<(), DeliveryError> {
        let capability = self.capability(actor)?.clone();
        if !capability.may_write {
            return Err(DeliveryError::NotAuthorizedToWrite {
                actor: actor.clone(),
                role: capability.role,
            });
        }
        let r = self.held(id)?;
        let (held_attempt, held_writer, scope) =
            (r.attempt.clone(), r.writer.clone(), r.scope.clone());
        let key = ResourceKey::Write(self.key_of(target));
        // A position inside this reservation's own scope, or nothing at all
        // for a target it does not own — see `TargetTag`.
        let tag = position(&scope, &key);

        if &held_attempt != attempt {
            // H06-R: late, and kept rather than applied.
            let entry = self.differences.entry(id.0).or_default();
            entry.push(StaleDifference {
                attempt: attempt.clone(),
                actor: actor.clone(),
                digest: Some(digest),
                target: tag,
                note: "delivered under an attempt that no longer holds the scope",
            });
            return Err(DeliveryError::StaleResult {
                held: held_attempt,
                offered: attempt.clone(),
                retained: entry.len(),
            });
        }
        if &held_writer != actor {
            return Err(DeliveryError::NotCurrentWriter {
                held: held_writer,
                offered: actor.clone(),
            });
        }
        // H06-C: a reservation that stood down may not deliver until it has
        // been re-admitted against the current holders — by either route.
        if let Some((holder_task, _)) = self.readmission_blocker(self.held(id)?) {
            return Err(DeliveryError::NotReadmitted {
                holder_task,
                target: tag,
            });
        }
        let tag = match tag {
            Some(tag) => tag,
            // An unowned target has no position, and the refusal carries no
            // value in its place.
            None => return Err(DeliveryError::UnboundWriteTarget { target: None }),
        };
        if self.delivered.get(&id.0).is_some_and(|d| d.accepted) {
            return Err(DeliveryError::AlreadyAccepted);
        }
        self.delivered.insert(
            id.0,
            Delivery {
                attempt: held_attempt,
                actor: actor.clone(),
                role: capability.role,
                target: tag,
                digest,
                reviews: Vec::new(),
                accepted: false,
            },
        );
        Ok(())
    }
}

impl Scheduler {
    /// An independent reviewer confirms **the same exact digest** that was
    /// delivered. A different digest is refused and not recorded: a review of
    /// something else is not a review of this.
    pub fn review(
        &mut self,
        id: ReservationId,
        reviewer: &ActorId,
        digest: &ArtifactDigest,
    ) -> Result<(), DeliveryError> {
        let capability = self.capability(reviewer)?.clone();
        if !capability.may_review {
            return Err(DeliveryError::NotAuthorizedToReview {
                actor: reviewer.clone(),
                role: capability.role,
            });
        }
        self.held(id)?;
        let delivery = self
            .delivered
            .get_mut(&id.0)
            .ok_or(DeliveryError::NothingDelivered)?;
        if &delivery.actor == reviewer {
            return Err(DeliveryError::ReviewerIsAuthor {
                actor: reviewer.clone(),
            });
        }
        if &delivery.digest != digest {
            return Err(DeliveryError::DigestMismatch {
                delivered: delivery.digest.clone(),
                offered: digest.clone(),
            });
        }
        if !delivery.reviews.iter().any(|r| &r.reviewer == reviewer) {
            delivery.reviews.push(Review {
                reviewer: reviewer.clone(),
                role: capability.role,
                digest: digest.clone(),
            });
        }
        Ok(())
    }

    /// Accept the current attempt's delivery: it exists, it is for the attempt
    /// that holds the scope, and an independent reviewer has confirmed the same
    /// exact digest. Acceptance is at-most-once and is never inherited across
    /// a handoff.
    pub fn accept(
        &mut self,
        id: ReservationId,
        attempt: &Attempt,
    ) -> Result<Acceptance, DeliveryError> {
        let held = self.held(id)?.attempt.clone();
        if &held != attempt {
            return Err(DeliveryError::StaleResult {
                held,
                offered: attempt.clone(),
                retained: self.differences(id).len(),
            });
        }
        let delivery = self
            .delivered
            .get_mut(&id.0)
            .ok_or(DeliveryError::NothingDelivered)?;
        if delivery.accepted {
            return Err(DeliveryError::AlreadyAccepted);
        }
        let confirmed = delivery
            .reviews
            .iter()
            .find(|r| r.digest == delivery.digest && r.reviewer != delivery.actor)
            .ok_or(DeliveryError::NotIndependentlyReviewed)?
            .reviewer
            .clone();
        delivery.accepted = true;
        Ok(Acceptance {
            reservation: id,
            attempt: delivery.attempt.clone(),
            writer: delivery.actor.clone(),
            reviewer: confirmed,
            digest: delivery.digest.clone(),
            target: delivery.target.clone(),
        })
    }
}

/// Whether an owned key covers a delivered one: equal, or the owned write key
/// is a directory ancestor of it. Deliberately *not* symmetric — owning a file
/// does not own the directory above it.
fn owns(owned: &ResourceKey, wanted: &ResourceKey) -> bool {
    match (owned, wanted) {
        (ResourceKey::Write(PathKey(a)), ResourceKey::Write(PathKey(b))) => {
            a.len() <= b.len() && a[..] == b[..a.len()]
        }
        (ResourceKey::Service(a), ResourceKey::Service(b)) => a == b,
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// Role delivery, independent review, acceptance (H06, C04). Additive: nothing
// above this line changed behaviour, and a caller that never authorizes an
// actor or delivers an artifact sees exactly the old scheduler.
// ---------------------------------------------------------------------------

/// A declared role. **A label only.** It names which outputs an actor is
/// responsible for (H06 경계) and grants nothing: write and review permission
/// come from [`ActorCapability`], which a trusted controller supplies
/// separately. Changing an actor's role — or its model — never widens rights.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Role {
    Architect,
    Builder,
    Tester,
    Analyst,
    Logger,
    Reviewer,
}

/// What a trusted controller has explicitly permitted one actor to do.
///
/// Both permissions default to *off*: an actor the controller never described
/// can neither deliver nor accept anything, and a role that looks like it
/// should be able to (a `Builder`) still cannot until it is said so here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActorCapability {
    pub actor: ActorId,
    pub role: Role,
    pub may_write: bool,
    pub may_review: bool,
}

impl ActorCapability {
    /// Report-only: may produce findings, may never deliver an artifact or
    /// accept one. This is the Analyst distinction H06-CH asks for, and it is
    /// a capability, not a consequence of the role.
    pub fn report_only(actor: ActorId, role: Role) -> Self {
        ActorCapability {
            actor,
            role,
            may_write: false,
            may_review: false,
        }
    }

    pub fn writer(actor: ActorId, role: Role) -> Self {
        ActorCapability {
            actor,
            role,
            may_write: true,
            may_review: false,
        }
    }

    pub fn reviewer(actor: ActorId, role: Role) -> Self {
        ActorCapability {
            actor,
            role,
            may_write: false,
            may_review: true,
        }
    }
}

/// The identity of what was produced: a caller-computed content digest, 64
/// lowercase hex. Opaque and fixed-width, so it carries no content and no path.
/// This module never computes it and never reads the artifact.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ArtifactDigest(String);

impl ArtifactDigest {
    pub fn parse(raw: &str) -> Result<ArtifactDigest, DeliveryError> {
        if raw.len() != 64 {
            return Err(DeliveryError::MalformedDigest("a digest is 64 hex digits"));
        }
        if !raw
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(DeliveryError::MalformedDigest(
                "a digest is lowercase hex only",
            ));
        }
        Ok(ArtifactDigest(raw.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// **Which of a reservation's own declared write targets** this record is
/// about: nothing more than a position in that reservation's scope, rendered
/// as `scope-<index>` over the sorted scope the grant recorded.
///
/// It is deliberately *not* derived from the path. A value derived from the
/// target — however it is hashed — is recomputable by anyone who can guess a
/// candidate, so publishing one in a refusal, a delivery record or a retained
/// difference would let a reader **confirm** a guessed path even though the
/// value itself contains no fragment of it. A position cannot do that: two
/// different paths declared in the same slot of two reservations render the
/// same value, and the index means nothing without the scheduler's own scope
/// for that reservation.
///
/// Consequently there is **no value at all** for a target the reservation does
/// not own: an unowned target has no position, and inventing one would put
/// the refused path back into the diagnostic in the only way that mattered.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct TargetTag(String);

impl TargetTag {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// The position of the owned key that covers `wanted`, if any owns it.
fn position(scope: &[ResourceKey], wanted: &ResourceKey) -> Option<TargetTag> {
    scope
        .iter()
        .position(|owned| owns(owned, wanted))
        .map(|index| TargetTag(format!("scope-{index}")))
}

/// Why a delivery, a review or an acceptance was refused. No path and no
/// artifact content appears in any variant — a target is a [`TargetTag`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeliveryError {
    UnknownReservation(ReservationId),
    /// The reservation was released; its scope is no longer owned.
    ReleasedReservation(ReservationId),
    /// An actor id that is empty or only whitespace identifies nobody.
    EmptyIdentity,
    /// The trusted controller never described this actor, so it may do nothing.
    UnknownActor(ActorId),
    /// Described, but not permitted to deliver. A role label is not authority.
    NotAuthorizedToWrite {
        actor: ActorId,
        role: Role,
    },
    /// H06-C: this reservation stopped holding its scope and a rival holds an
    /// overlapping target now, so it must be re-admitted before it may
    /// deliver. The rival's task is named so the wait is actionable; `target`
    /// is this reservation's own scope position, never a path, and is `None`
    /// for a target it does not own.
    NotReadmitted {
        holder_task: String,
        target: Option<TargetTag>,
    },
    /// Described, but not permitted to accept another actor's work.
    NotAuthorizedToReview {
        actor: ActorId,
        role: Role,
    },
    /// Delivering under an actor that is not the reservation's current writer.
    NotCurrentWriter {
        held: ActorId,
        offered: ActorId,
    },
    /// A write target outside the scope this reservation actually owns.
    ///
    /// `target` is always `None`: an unowned target has no position in the
    /// reservation's scope, and nothing derived from the path may stand in for
    /// one. The field is kept so the variant's shape does not change.
    UnboundWriteTarget {
        target: Option<TargetTag>,
    },
    /// H06-R: a result for an attempt that no longer holds the scope. It is
    /// kept as a difference — see [`Scheduler::differences`] — and supersedes
    /// nothing. `retained` is how many differences this reservation now holds.
    StaleResult {
        held: Attempt,
        offered: Attempt,
        retained: usize,
    },
    /// H06-X: no actor may independently review its own delivery.
    ReviewerIsAuthor {
        actor: ActorId,
    },
    /// The reviewer examined something other than what was delivered.
    DigestMismatch {
        delivered: ArtifactDigest,
        offered: ArtifactDigest,
    },
    /// Nothing has been delivered for the current attempt.
    NothingDelivered,
    /// No independent reviewer has confirmed this exact digest yet.
    NotIndependentlyReviewed,
    /// One acceptance is not two.
    AlreadyAccepted,
    MalformedDigest(&'static str),
}

/// One independent reviewer's confirmation of one exact digest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Review {
    pub reviewer: ActorId,
    pub role: Role,
    pub digest: ArtifactDigest,
}

/// What the current owner delivered, and who has confirmed it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Delivery {
    pub attempt: Attempt,
    pub actor: ActorId,
    pub role: Role,
    pub target: TargetTag,
    pub digest: ArtifactDigest,
    pub reviews: Vec<Review>,
    pub accepted: bool,
}

/// A result or an owner that no longer holds the scope, kept explicitly.
///
/// This is the H06-R contract in one type: a late result is **preserved as a
/// difference** and never supersedes the current proof. Nothing here is ever
/// promoted, merged or cleared.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StaleDifference {
    pub attempt: Attempt,
    pub actor: ActorId,
    /// Present when the difference carried an artifact; absent for a bare
    /// transition from an obsolete attempt.
    pub digest: Option<ArtifactDigest>,
    pub target: Option<TargetTag>,
    /// Why it is a difference and not the current state.
    pub note: &'static str,
}

/// A completed H06 delivery: one owner's artifact, confirmed by one
/// independent reviewer over the same exact digest, for a target the
/// reservation actually owns.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Acceptance {
    pub reservation: ReservationId,
    pub attempt: Attempt,
    pub writer: ActorId,
    pub reviewer: ActorId,
    pub digest: ArtifactDigest,
    pub target: TargetTag,
}

fn resume_condition(reason: &DeferReason) -> String {
    match reason {
        DeferReason::ResourceHeld { holder_task, .. } => {
            format!("holder task {holder_task} releases or completes its scope")
        }
        DeferReason::IsolationNotProven { detail } => {
            format!("caller supplies an enforced isolation proof ({detail})")
        }
        DeferReason::ReviewerIsAuthor { .. } => {
            "caller names an independent reviewer distinct from the author".to_string()
        }
        DeferReason::UnsupportedModel { model } => {
            format!("model {} gains an explicit capacity entry", model.0)
        }
        DeferReason::OverCapacity { model, .. } => {
            format!("a {} reservation is released", model.0)
        }
        DeferReason::NotReadmitted { holder_task, .. } => {
            format!(
                "this task is re-admitted after holder task {holder_task} releases \
                 or completes the overlapping target"
            )
        }
        DeferReason::WriterNotPermitted { .. } => {
            "a writer permitted to write is assigned to this task".to_string()
        }
    }
}

// ---------------------------------------------------------------------------
// Tests — rustc --test --edition 2021 src/ownership.rs
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn actor(s: &str) -> ActorId {
        ActorId(s.to_string())
    }

    fn req(
        task: &str,
        writer: &str,
        reviewer: &str,
        model: &str,
        writes: &[&str],
        services: &[&str],
    ) -> ReservationRequest {
        ReservationRequest {
            task_id: task.to_string(),
            attempt: Attempt {
                owner: actor(writer),
                seq: 1,
            },
            writer: actor(writer),
            reviewer: actor(reviewer),
            model: ModelId(model.to_string()),
            writes: writes.iter().map(|s| s.to_string()).collect(),
            services: services.iter().map(|s| s.to_string()).collect(),
            isolation: IsolationProof::Proven {
                evidence: "caller-proof".into(),
            },
        }
    }

    fn caps() -> Capacity {
        Capacity::new()
            .with_model("model-a", 3)
            .with_model("model-b", 1)
    }

    fn sched() -> Scheduler {
        Scheduler::new(Normalizer::new(), caps())
    }

    fn granted_tasks(o: &ScheduleOutcome) -> Vec<String> {
        o.granted.iter().map(|r| r.task_id.clone()).collect()
    }

    fn deferred_tasks(o: &ScheduleOutcome) -> Vec<String> {
        o.deferred.iter().map(|d| d.task_id.clone()).collect()
    }

    /// C04-N: distinct crate owners with separate outputs run concurrently,
    /// and each grant is recorded separately.
    #[test]
    fn c04_n_disjoint_owners_assigned_concurrently() {
        let mut s = sched();
        let out = s.schedule(&[
            req("t1", "w1", "r1", "model-a", &["crates/alpha/src"], &[]),
            req("t2", "w2", "r2", "model-a", &["crates/beta/src"], &[]),
        ]);
        assert_eq!(granted_tasks(&out), vec!["t1", "t2"]);
        assert!(out.deferred.is_empty());
        assert_ne!(out.granted[0].id, out.granted[1].id);
    }

    /// C04-B: a directory and a file beneath it split into one writer and
    /// one wait.
    #[test]
    fn c04_b_directory_and_child_split_one_writer_one_wait() {
        let mut s = sched();
        let out = s.schedule(&[
            req("t1", "w1", "r1", "model-a", &["docs/guide"], &[]),
            req("t2", "w2", "r2", "model-a", &["docs/guide/intro.md"], &[]),
        ]);
        assert_eq!(granted_tasks(&out), vec!["t1"]);
        assert_eq!(deferred_tasks(&out), vec!["t2"]);
        assert_eq!(
            out.deferred[0].reason,
            DeferReason::ResourceHeld {
                key: ResourceKey::Write(PathKey(vec!["docs".into(), "guide".into()])),
                holder_task: "t1".into(),
                only_under_fold: false,
            }
        );
    }

    /// C04 상태와 복구: a declared path alias is the same resource.
    #[test]
    fn c04_alias_path_is_the_same_resource() {
        let norm = Normalizer::new().with_alias("alias/out", "work/out");
        let mut s = Scheduler::new(norm, caps());
        let out = s.schedule(&[
            req("t1", "w1", "r1", "model-a", &["work/out/report.md"], &[]),
            req("t2", "w2", "r2", "model-a", &["alias/out/report.md"], &[]),
        ]);
        assert_eq!(granted_tasks(&out), vec!["t1"]);
        assert_eq!(deferred_tasks(&out), vec!["t2"]);
    }

    /// C04 경계: a shared lockfile / service / store write is serialized.
    #[test]
    fn c04_shared_service_key_is_serialized() {
        let mut s = sched();
        let out = s.schedule(&[
            req(
                "t1",
                "w1",
                "r1",
                "model-a",
                &["a/one.rs"],
                &["lock:Cargo.lock"],
            ),
            req(
                "t2",
                "w2",
                "r2",
                "model-a",
                &["b/two.rs"],
                &["lock:Cargo.lock"],
            ),
        ]);
        assert_eq!(granted_tasks(&out), vec!["t1"]);
        assert_eq!(
            out.deferred[0].reason,
            DeferReason::ResourceHeld {
                key: ResourceKey::Service("lock:Cargo.lock".into()),
                holder_task: "t1".into(),
                only_under_fold: false,
            }
        );
    }

    /// C04-X: isolation enforcement not proven -> not assigned, and no
    /// substitute worker is granted a wider scope.
    #[test]
    fn c04_x_unproven_isolation_is_not_assigned() {
        let mut s = sched();
        let mut r = req("t1", "w1", "r1", "model-a", &["svc/api"], &[]);
        r.isolation = IsolationProof::Unverified;
        let out = s.schedule(&[r]);
        assert!(out.granted.is_empty());
        assert_eq!(
            out.deferred[0].reason,
            DeferReason::IsolationNotProven {
                detail: "no isolation proof supplied"
            }
        );
        assert!(s.reservations().is_empty());
    }

    /// C04 경계: a plain worktree separation is not an isolation boundary.
    #[test]
    fn c04_worktree_only_is_not_an_isolation_boundary() {
        let mut s = sched();
        let mut r = req("t1", "w1", "r1", "model-a", &["svc/api"], &[]);
        r.isolation = IsolationProof::WorktreeOnly;
        let out = s.schedule(&[r]);
        assert!(out.granted.is_empty());
        assert_eq!(
            out.deferred[0].reason,
            DeferReason::IsolationNotProven {
                detail: "worktree separation is not an enforced boundary"
            }
        );
    }

    /// C04 경계: concurrency follows the caller's explicit capacity, with no
    /// built-in parallelism constant; the 4th request on a limit of 3 waits.
    #[test]
    fn c04_concurrency_follows_explicit_capacity_only() {
        let mut s = sched();
        let out = s.schedule(&[
            req("t1", "w1", "r1", "model-a", &["p/1"], &[]),
            req("t2", "w2", "r2", "model-a", &["p/2"], &[]),
            req("t3", "w3", "r3", "model-a", &["p/3"], &[]),
            req("t4", "w4", "r4", "model-a", &["p/4"], &[]),
        ]);
        assert_eq!(granted_tasks(&out), vec!["t1", "t2", "t3"]);
        assert_eq!(
            out.deferred[0].reason,
            DeferReason::OverCapacity {
                model: ModelId("model-a".into()),
                limit: 3
            }
        );
    }

    /// C04-R: only a confirmed-unstarted reservation is released; a started
    /// one and an unknown id are not.
    #[test]
    fn c04_r_release_only_confirmed_unstarted() {
        let mut s = sched();
        let out = s.schedule(&[
            req("t1", "w1", "r1", "model-a", &["x/1"], &[]),
            req("t2", "w2", "r2", "model-a", &["x/2"], &[]),
        ]);
        let (a, b) = (out.granted[0].id, out.granted[1].id);
        let at1 = Attempt {
            owner: actor("w1"),
            seq: 1,
        };
        let at2 = Attempt {
            owner: actor("w2"),
            seq: 1,
        };

        s.mark_started(b, &at2).expect("start");
        assert_eq!(
            s.release_unstarted(b, &at2),
            Err(OwnershipError::AlreadyStarted(b))
        );
        assert_eq!(
            s.release_unstarted(ReservationId(9999), &at1),
            Err(OwnershipError::UnknownReservation(ReservationId(9999)))
        );

        let freed = s.release_unstarted(a, &at1).expect("rollback");
        assert_eq!(
            freed,
            vec![ResourceKey::Write(PathKey(vec!["x".into(), "1".into()]))]
        );
        // The freed scope is reusable; the started one is still held.
        let out2 = s.schedule(&[
            req("t3", "w3", "r3", "model-a", &["x/1"], &[]),
            req("t4", "w4", "r4", "model-a", &["x/2"], &[]),
        ]);
        assert_eq!(granted_tasks(&out2), vec!["t3"]);
        assert_eq!(deferred_tasks(&out2), vec!["t4"]);
    }

    /// H06-N: two separated outputs are owned independently and each grant
    /// carries its own author/independent-reviewer pair for the integrator.
    #[test]
    fn h06_n_independent_outputs_keep_distinct_reviewers() {
        let mut s = sched();
        let out = s.schedule(&[
            req("doc-a", "writer-1", "rev-2", "model-a", &["docs/a.md"], &[]),
            req("doc-b", "writer-2", "rev-1", "model-a", &["docs/b.md"], &[]),
        ]);
        assert_eq!(out.granted.len(), 2);
        for g in &out.granted {
            assert_ne!(g.writer, g.reviewer);
        }
        assert_eq!(out.granted[0].reviewer, actor("rev-2"));
        assert_eq!(out.granted[1].reviewer, actor("rev-1"));
    }

    /// H06-B: when only unqualified models remain, that task alone waits and
    /// the independent task continues.
    #[test]
    fn h06_b_unsupported_model_waits_alone() {
        let mut s = sched();
        let out = s.schedule(&[
            req("t1", "w1", "r1", "model-unknown", &["m/1"], &[]),
            req("t2", "w2", "r2", "model-a", &["m/2"], &[]),
        ]);
        assert_eq!(granted_tasks(&out), vec!["t2"]);
        assert_eq!(
            out.deferred[0].reason,
            DeferReason::UnsupportedModel {
                model: ModelId("model-unknown".into())
            }
        );
    }

    /// H06-X: author == independent reviewer, or an overlapping write
    /// boundary, rejects the assignment.
    #[test]
    fn h06_x_reviewer_is_author_or_overlap_is_rejected() {
        let mut s = sched();
        let out = s.schedule(&[req("t1", "same", "same", "model-a", &["y/1"], &[])]);
        assert!(out.granted.is_empty());
        assert_eq!(
            out.deferred[0].reason,
            DeferReason::ReviewerIsAuthor {
                actor: actor("same")
            }
        );

        let out2 = s.schedule(&[
            req("t2", "w2", "r2", "model-a", &["y/2"], &[]),
            req("t3", "w3", "r3", "model-a", &["y/2"], &[]),
        ]);
        assert_eq!(granted_tasks(&out2), vec!["t2"]);
        assert_eq!(deferred_tasks(&out2), vec!["t3"]);
    }

    /// H06-R: after a handoff the previous writer's late, obsolete attempt
    /// does not overwrite the current owner; it is reported as a difference.
    #[test]
    fn h06_r_late_obsolete_attempt_does_not_overwrite() {
        let mut s = sched();
        let out = s.schedule(&[req("t1", "old", "rev", "model-a", &["h/1"], &[])]);
        let id = out.granted[0].id;
        let old = Attempt {
            owner: actor("old"),
            seq: 1,
        };
        let new = Attempt {
            owner: actor("new"),
            seq: 2,
        };

        s.handoff(id, actor("new"), actor("rev"), new.clone())
            .expect("handoff");

        assert_eq!(
            s.mark_started(id, &old),
            Err(OwnershipError::StaleAttempt {
                held: new.clone(),
                offered: old.clone()
            })
        );
        assert_eq!(
            s.release_unstarted(id, &old),
            Err(OwnershipError::StaleAttempt {
                held: new.clone(),
                offered: old
            })
        );
        let held = &s.reservations()[0];
        assert_eq!(held.writer, actor("new"));
        assert_eq!(held.attempt, new);
        assert_eq!(held.state, ReservationState::Reserved);
    }

    /// H06 경계: changing the model is not a reason to widen authority — a
    /// held resource stays held and no larger scope is produced.
    #[test]
    fn h06_model_change_does_not_widen_authority() {
        let mut s = sched();
        let first = s.schedule(&[req("t1", "w1", "r1", "model-b", &["sec/zone"], &[])]);
        assert_eq!(granted_tasks(&first), vec!["t1"]);

        let mut retry = req("t2", "w2", "r2", "model-b", &["sec/zone/file"], &[]);
        let out_b = s.schedule(std::slice::from_ref(&retry));
        assert_eq!(deferred_tasks(&out_b), vec!["t2"]);

        retry.model = ModelId("model-a".into());
        let out_a = s.schedule(&[retry]);
        assert!(out_a.granted.is_empty());
        assert_eq!(
            out_a.deferred[0].reason,
            DeferReason::ResourceHeld {
                key: ResourceKey::Write(PathKey(vec!["sec".into(), "zone".into()])),
                holder_task: "t1".into(),
                only_under_fold: false,
            }
        );
        assert_eq!(s.reservations().len(), 1);
    }
}
