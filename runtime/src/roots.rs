//! A04 config-root resolution, per request, read-only.
//!
//! Scope and non-goals
//! - A root, a binary and a port are resolved ONLY from values the caller passes in.
//!   This module never reads the process environment, never reads HOME, never consults
//!   the process cwd and never mutates any process-global state. The CH baseline
//!   (`ch/ch-baseline.json`, CH-root-3/CH-root-4) derives a root from HOME and binds
//!   relative paths to the cwd; both are rejected here instead of being reproduced.
//!   The platform HOME priority order and any GUI wiring are UNKNOWN and are not invented.
//! - Preserved from the baseline: provenance is reported for every pick (CH-root-1/2,
//!   CH-port-1/2/3), an invalid input is an error and never silently falls back
//!   (CH-root-5, CH-port-4/5), and a read-only query creates no directory (CH-nomkdir).
//! - `confirm_identity` re-validates that the target is still the same object. That is
//!   a detection check between two observations; it is NOT an atomic-write guarantee
//!   and nothing here performs or promises an atomic write. No writes occur at all.
//! - OS scope: strong identity (device + inode) is unix-only; see `Identity`. On other
//!   targets identity is the canonical path plus file type, which is weaker, and
//!   `Identity::is_strong` reports which one was used.
//! - No `unsafe`. Edition 2021. No external dependencies.
//!
//! Tests: `rustc --test --edition 2021 src/roots.rs`

use std::fmt;
use std::io;
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// Where a resolved value came from. Mirrors the baseline's `source` strings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Provenance {
    /// An explicit command-line value.
    Flag,
    /// A value the caller read from a request-scoped environment copy.
    Env,
}

impl Provenance {
    pub fn as_str(self) -> &'static str {
        match self {
            Provenance::Flag => "flag",
            Provenance::Env => "env",
        }
    }
}

impl fmt::Display for Provenance {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One caller-supplied value together with where it came from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sourced<T> {
    pub value: T,
    pub provenance: Provenance,
}

impl<T> Sourced<T> {
    pub fn flag(value: T) -> Self {
        Sourced {
            value,
            provenance: Provenance::Flag,
        }
    }
    pub fn env(value: T) -> Self {
        Sourced {
            value,
            provenance: Provenance::Env,
        }
    }
}

/// Why a request could not be resolved. Messages never contain a caller path: a path is
/// rendered as its final component only (`redact`), so private locations do not leak.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolveError {
    /// No root was supplied. The request is unconfigured; nothing is created, nothing
    /// is guessed. This is the state the CH baseline filled from HOME instead.
    RootUnconfigured,
    /// A root was supplied but is not an absolute path.
    RootNotAbsolute { name: String },
    /// A root was supplied but contains `.`, `..` or is otherwise non-canonical.
    RootNotCanonical { name: String },
    /// The root does not exist, or is not a directory. Not created, not replaced.
    RootUnusable { name: String, reason: &'static str },
    /// The target changed identity between resolution and the identity re-check.
    RootChanged { name: String },
    /// The binary was not supplied, is not absolute, or is not a regular file.
    BinaryUnusable { name: String, reason: &'static str },
    /// The port is outside 1-65535. Never replaced by a default.
    PortInvalid { value: i64 },
    /// The caller cancelled this request. No state was produced and nothing was stored.
    Cancelled,
}

/// Last component of a path, or `<unnamed>`. The parent directories are withheld.
fn redact(p: &Path) -> String {
    p.file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "<unnamed>".to_string())
}

impl fmt::Display for ResolveError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ResolveError::RootUnconfigured => {
                write!(f, "unconfigured: no root was given; pass an absolute root")
            }
            ResolveError::RootNotAbsolute { name } => {
                write!(f, "root '{name}' is not an absolute path")
            }
            ResolveError::RootNotCanonical { name } => {
                write!(f, "root '{name}' is not canonical")
            }
            ResolveError::RootUnusable { name, reason } => {
                write!(f, "root '{name}' is unusable: {reason}")
            }
            ResolveError::RootChanged { name } => {
                write!(f, "root '{name}' changed identity since it was validated")
            }
            ResolveError::BinaryUnusable { name, reason } => {
                write!(f, "binary '{name}' is unusable: {reason}")
            }
            ResolveError::PortInvalid { value } => {
                write!(f, "invalid port '{value}' (expected 1-65535)")
            }
            ResolveError::Cancelled => write!(f, "cancelled by the caller"),
        }
    }
}

impl std::error::Error for ResolveError {}

/// What the filesystem looked like at one observation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stat {
    pub is_dir: bool,
    pub is_file: bool,
    /// Device id; unix only. `None` elsewhere.
    pub dev: Option<u64>,
    /// Inode number; unix only. `None` elsewhere.
    pub ino: Option<u64>,
}

/// The identity of an observed target, used to detect that it was swapped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    pub canonical: PathBuf,
    pub dev: Option<u64>,
    pub ino: Option<u64>,
    pub is_dir: bool,
}

impl Identity {
    /// True when device+inode were available (unix). Otherwise the comparison rests on
    /// the canonical path and file type alone, which a same-path replacement defeats.
    pub fn is_strong(&self) -> bool {
        self.dev.is_some() && self.ino.is_some()
    }
}

/// Read-only filesystem access. Injected so tests can use isolated dummy directories.
/// Nothing in this trait creates, writes or removes anything.
pub trait FsProbe {
    /// Metadata of `path`, following symlinks. `Ok(None)` when it does not exist.
    fn stat(&self, path: &Path) -> io::Result<Option<Stat>>;
    /// Fully resolved path (symlinks and `..` removed).
    fn canonicalize(&self, path: &Path) -> io::Result<PathBuf>;
}

/// `FsProbe` over the real filesystem. Read-only by construction.
#[derive(Debug, Default, Clone, Copy)]
pub struct StdFs;

impl FsProbe for StdFs {
    fn stat(&self, path: &Path) -> io::Result<Option<Stat>> {
        match std::fs::metadata(path) {
            Ok(m) => Ok(Some(to_stat(&m))),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }
    fn canonicalize(&self, path: &Path) -> io::Result<PathBuf> {
        std::fs::canonicalize(path)
    }
}

#[cfg(unix)]
fn to_stat(m: &std::fs::Metadata) -> Stat {
    use std::os::unix::fs::MetadataExt;
    Stat {
        is_dir: m.is_dir(),
        is_file: m.is_file(),
        dev: Some(m.dev()),
        ino: Some(m.ino()),
    }
}

#[cfg(not(unix))]
fn to_stat(m: &std::fs::Metadata) -> Stat {
    Stat {
        is_dir: m.is_dir(),
        is_file: m.is_file(),
        dev: None,
        ino: None,
    }
}

/// Per-request cancellation. Each request owns its own token; there is no shared or
/// static flag, so cancelling one request cannot affect another or any later default.
#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    pub fn new() -> Self {
        CancelToken(Arc::new(AtomicBool::new(false)))
    }
    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// One read-only request. Every field is supplied by the caller; the module adds nothing.
/// Holding the values here (rather than reading them at use time) is the "read-only copy
/// per request" rule: two concurrent requests never share or swap configuration.
#[derive(Debug, Clone)]
pub struct Request {
    /// Explicit absolute root. `None` means unconfigured, which stays unconfigured.
    pub root: Option<Sourced<PathBuf>>,
    /// Explicit absolute path of the binary to run. Never searched for on PATH here.
    pub binary: Option<Sourced<PathBuf>>,
    /// Explicit port. Widened to i64 so an out-of-range input is reportable, not wrapped.
    pub port: Option<Sourced<i64>>,
    pub cancel: CancelToken,
}

impl Request {
    /// A request with nothing configured.
    pub fn empty() -> Self {
        Request {
            root: None,
            binary: None,
            port: None,
            cancel: CancelToken::new(),
        }
    }
    pub fn with_root(mut self, root: Sourced<PathBuf>) -> Self {
        self.root = Some(root);
        self
    }
    pub fn with_binary(mut self, binary: Sourced<PathBuf>) -> Self {
        self.binary = Some(binary);
        self
    }
    pub fn with_port(mut self, port: Sourced<i64>) -> Self {
        self.port = Some(port);
        self
    }
}

/// A resolved, validated request. Produced only from explicit input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    pub root: Sourced<PathBuf>,
    pub root_identity: Identity,
    pub binary: Sourced<PathBuf>,
    pub port: Sourced<u16>,
}

/// Lexically canonical: absolute and built from normal components only (no `.`, no `..`,
/// no empty or repeated separators). Checked before touching the filesystem so a
/// traversal-shaped path is rejected rather than resolved.
fn is_lexically_canonical(p: &Path) -> bool {
    let mut comps = p.components().peekable();
    // A Windows absolute path is `Prefix` then `RootDir` then normal components
    // (`C:\a` → Prefix(`C:`), RootDir, Normal(`a`)); a prefix on its own (`C:a`) is
    // relative to that drive's working directory, so the root separator is required.
    if matches!(comps.peek(), Some(Component::Prefix(_))) {
        comps.next();
    }
    if !matches!(comps.next(), Some(Component::RootDir)) {
        return false;
    }
    if !comps.all(|c| matches!(c, Component::Normal(_))) {
        return false;
    }
    // `Path::components` silently drops `.`, `//` and a trailing `/`, so the raw text is
    // inspected as well: a path only differing by those is not the canonical spelling.
    let raw = match p.to_str() {
        Some(s) => s,
        // Non-UTF-8 is judged by components alone; it cannot be compared textually here.
        None => return true,
    };
    let sep = |c: char| c == '/' || (cfg!(windows) && c == '\\');
    let body = raw.trim_start_matches(sep);
    if body.is_empty() {
        return true; // the root itself
    }
    body.split(sep)
        .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

/// Whether two volume prefixes name the same volume. Identical spellings do. Beyond
/// that, exactly one translation is granted: resolving a path on Windows returns the
/// verbatim (`\\?\C:\…`) spelling of a drive, which is documented to be the same drive
/// as its plain (`C:`) spelling, and drive letters are case-insensitive. No other pair
/// is assumed equal — a device namespace path, a network share against its verbatim
/// spelling, or any shape added later is a prefix this code has not been taught, and an
/// unknown shape is refused by name rather than guessed at by trimming text.
fn same_volume(asked: Prefix<'_>, resolved: Prefix<'_>) -> bool {
    match (asked, resolved) {
        (Prefix::Disk(a), Prefix::VerbatimDisk(b)) => a.eq_ignore_ascii_case(&b),
        (a, b) => a == b,
    }
}

/// Whether the path the filesystem resolved to is the one that was asked for. A root
/// that resolves elsewhere (a symlinked root) is a different object than the one asked
/// for and must be refused, so this is an identity test, not a tidy-up. The two may
/// still differ in how the volume is spelled (see `same_volume`); everything after the
/// volume must match component for component, so a different directory stays refused
/// however it is written.
fn same_resolved_path(asked: &Path, resolved: &Path) -> bool {
    if asked == resolved {
        return true;
    }
    let mut a = asked.components();
    let mut r = resolved.components();
    match (a.next(), r.next()) {
        (Some(Component::Prefix(x)), Some(Component::Prefix(y)))
            if same_volume(x.kind(), y.kind()) => {}
        _ => return false,
    }
    a.eq(r)
}

/// Validate an explicit root and capture its identity. Read-only: no directory is ever
/// created, so a missing root simply stays unconfigured/unusable (CH-nomkdir preserved).
fn validate_root(root: &Path, fs: &dyn FsProbe) -> Result<Identity, ResolveError> {
    let name = redact(root);
    if !root.is_absolute() {
        return Err(ResolveError::RootNotAbsolute { name });
    }
    if !is_lexically_canonical(root) {
        return Err(ResolveError::RootNotCanonical { name });
    }
    let st = fs.stat(root).map_err(|_| ResolveError::RootUnusable {
        name: name.clone(),
        reason: "not readable",
    })?;
    let st = match st {
        Some(s) => s,
        // A root that is not there is reported as unconfigured-for-use, never created.
        None => {
            return Err(ResolveError::RootUnusable {
                name,
                reason: "does not exist",
            })
        }
    };
    if !st.is_dir {
        return Err(ResolveError::RootUnusable {
            name,
            reason: "is not a directory",
        });
    }
    let canonical = fs
        .canonicalize(root)
        .map_err(|_| ResolveError::RootUnusable {
            name: name.clone(),
            reason: "not readable",
        })?;
    // A path that resolves elsewhere (symlinked root) is a different object than the one
    // asked for: reject rather than silently following it.
    if !same_resolved_path(root, &canonical) {
        return Err(ResolveError::RootNotCanonical { name });
    }
    Ok(Identity {
        canonical,
        dev: st.dev,
        ino: st.ino,
        is_dir: st.is_dir,
    })
}

fn validate_binary(bin: &Path, fs: &dyn FsProbe) -> Result<(), ResolveError> {
    let name = redact(bin);
    if !bin.is_absolute() {
        return Err(ResolveError::BinaryUnusable {
            name,
            reason: "is not an absolute path",
        });
    }
    if !is_lexically_canonical(bin) {
        return Err(ResolveError::BinaryUnusable {
            name,
            reason: "is not canonical",
        });
    }
    match fs.stat(bin) {
        Ok(Some(st)) if st.is_file => Ok(()),
        Ok(Some(_)) => Err(ResolveError::BinaryUnusable {
            name,
            reason: "is not a regular file",
        }),
        Ok(None) => Err(ResolveError::BinaryUnusable {
            name,
            reason: "does not exist",
        }),
        Err(_) => Err(ResolveError::BinaryUnusable {
            name,
            reason: "not readable",
        }),
    }
}

fn validate_port(port: i64) -> Result<u16, ResolveError> {
    if (1..=65535).contains(&port) {
        Ok(port as u16)
    } else {
        // Preserves CH-port-4/5: an invalid port is an error, never the default.
        Err(ResolveError::PortInvalid { value: port })
    }
}

/// Resolve one request. Read-only and self-contained: no environment, no HOME, no cwd,
/// no PATH search, no directory creation, no process-global mutation.
pub fn resolve(req: &Request, fs: &dyn FsProbe) -> Result<Plan, ResolveError> {
    if req.cancel.is_cancelled() {
        return Err(ResolveError::Cancelled);
    }
    let root = req.root.as_ref().ok_or(ResolveError::RootUnconfigured)?;
    let root_identity = validate_root(&root.value, fs)?;

    let binary = req.binary.as_ref().ok_or(ResolveError::BinaryUnusable {
        name: "<none>".to_string(),
        reason: "was not given",
    })?;
    validate_binary(&binary.value, fs)?;

    let port = req
        .port
        .as_ref()
        .ok_or(ResolveError::PortInvalid { value: 0 })?;
    let resolved_port = validate_port(port.value)?;

    if req.cancel.is_cancelled() {
        return Err(ResolveError::Cancelled);
    }
    Ok(Plan {
        root: Sourced {
            value: root.value.clone(),
            provenance: root.provenance,
        },
        root_identity,
        binary: Sourced {
            value: binary.value.clone(),
            provenance: binary.provenance,
        },
        port: Sourced {
            value: resolved_port,
            provenance: port.provenance,
        },
    })
}

impl Plan {
    /// Re-observe the root and confirm it is still the same object as at resolve time.
    ///
    /// This is a check between two observations, nothing more. It does not lock the path,
    /// does not make any later operation atomic, and gives NO atomic-write guarantee: a
    /// swap after this call is still possible. It exists so that a detected change stops
    /// the plan (A04-X) instead of letting it act on a different target.
    /// On non-unix targets the comparison is path+type only; see `Identity::is_strong`.
    pub fn confirm_identity(&self, fs: &dyn FsProbe) -> Result<(), ResolveError> {
        let name = redact(&self.root.value);
        let again = validate_root(&self.root.value, fs)
            .map_err(|_| ResolveError::RootChanged { name: name.clone() })?;
        if again == self.root_identity {
            Ok(())
        } else {
            Err(ResolveError::RootChanged { name })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;
    use std::fs;
    use std::path::PathBuf;

    /// An isolated dummy directory tree, removed on drop. No real HOME is touched.
    struct Dummy(PathBuf);

    impl Dummy {
        fn new(tag: &str) -> Dummy {
            let base = std::env::temp_dir();
            let uniq = format!(
                "a04-{tag}-{}-{:p}",
                std::process::id(),
                &base as *const PathBuf
            );
            let dir = fs::canonicalize(&base).unwrap().join(uniq);
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Dummy(dir)
        }
        fn dir(&self, rel: &str) -> PathBuf {
            let p = self.0.join(rel);
            fs::create_dir_all(&p).unwrap();
            p
        }
        fn file(&self, rel: &str) -> PathBuf {
            let p = self.0.join(rel);
            fs::write(&p, b"#!/bin/sh\n").unwrap();
            p
        }
        fn entries(&self) -> usize {
            fs::read_dir(&self.0).unwrap().count()
        }
    }

    impl Drop for Dummy {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn req(root: Option<PathBuf>, bin: PathBuf, port: i64) -> Request {
        let mut r = Request::empty()
            .with_binary(Sourced::flag(bin))
            .with_port(Sourced::flag(port));
        if let Some(p) = root {
            r = r.with_root(Sourced::flag(p));
        }
        r
    }

    // --- the two surrogate Reds, now specified on the real module ------------------

    /// Was Red on the surrogate: "no explicit root yet produced <HOME>/aigentry/_orchestrator".
    #[test]
    fn unconfigured_request_invents_no_root() {
        let d = Dummy::new("unconf");
        let bin = d.file("aigentry");
        let err = resolve(&req(None, bin, 3848), &StdFs).unwrap_err();
        assert_eq!(err, ResolveError::RootUnconfigured);
    }

    /// Was Red on the surrogate: "relative root joined onto the process cwd".
    #[test]
    fn relative_root_is_rejected_not_bound_to_cwd() {
        let d = Dummy::new("rel");
        let bin = d.file("aigentry");
        let err = resolve(&req(Some(PathBuf::from("rootA")), bin, 3848), &StdFs).unwrap_err();
        assert_eq!(
            err,
            ResolveError::RootNotAbsolute {
                name: "rootA".to_string()
            }
        );
    }

    // --- A04-N: explicit root + explicit port, with provenance ---------------------

    #[test]
    fn explicit_root_binary_and_port_resolve_with_provenance() {
        let d = Dummy::new("n");
        let root_a = d.dir("rootA");
        let bin = d.file("aigentry");
        let mut r = req(Some(root_a.clone()), bin.clone(), 5001);
        r.port = Some(Sourced::env(5001));
        let plan = resolve(&r, &StdFs).unwrap();
        assert_eq!(plan.root.value, root_a);
        assert_eq!(plan.root.provenance, Provenance::Flag);
        assert_eq!(plan.binary.value, bin);
        assert_eq!(plan.binary.provenance, Provenance::Flag);
        assert_eq!(plan.port.value, 5001);
        assert_eq!(plan.port.provenance, Provenance::Env);
        // Nothing outside the named root was selected.
        assert_eq!(plan.root_identity.canonical, root_a);
    }

    #[test]
    fn port_out_of_range_is_rejected_without_falling_back() {
        let d = Dummy::new("port");
        let root = d.dir("rootA");
        let bin = d.file("aigentry");
        for bad in [0i64, 65536, -1] {
            let err = resolve(&req(Some(root.clone()), bin.clone(), bad), &StdFs).unwrap_err();
            assert_eq!(err, ResolveError::PortInvalid { value: bad });
        }
    }

    // --- A04-B: a missing root ends unconfigured and creates nothing ---------------

    #[test]
    fn missing_root_is_unusable_and_creates_no_directory() {
        let d = Dummy::new("b");
        let bin = d.file("aigentry");
        let before = d.entries();
        let absent = d.0.join("absent");
        let err = resolve(&req(Some(absent.clone()), bin, 3848), &StdFs).unwrap_err();
        assert_eq!(
            err,
            ResolveError::RootUnusable {
                name: "absent".to_string(),
                reason: "does not exist"
            }
        );
        assert!(!absent.exists(), "the query created the root");
        assert_eq!(d.entries(), before, "the directory count changed");
    }

    /// The canonical shape is "absolute, then normal components only". On Windows the
    /// absolute spelling carries a drive or verbatim prefix ahead of the root separator
    /// (`C:\\a` is Prefix, RootDir, Normal); judging that prefix as a non-normal
    /// component rejected every real Windows root before it was ever stat-ed.
    #[test]
    fn the_canonical_shape_is_judged_the_same_way_on_both_platforms() {
        assert!(is_lexically_canonical(Path::new("/a/b")));
        assert!(!is_lexically_canonical(Path::new("/a/../b")));
        assert!(!is_lexically_canonical(Path::new("a/b")));
        #[cfg(windows)]
        {
            assert!(is_lexically_canonical(Path::new(r"C:\a\b")));
            assert!(is_lexically_canonical(Path::new(r"\\?\C:\a\b")));
            assert!(!is_lexically_canonical(Path::new(r"C:a\b")));
            assert!(!is_lexically_canonical(Path::new(r"C:\a\..\b")));
        }
    }

    /// A path whose text is not valid Unicode cannot be inspected as text, so the
    /// component rule is the only thing judging it: a traversal hidden in such a path
    /// is still a traversal and is still refused.
    /// Only the spelling of an unrepresentable name differs per platform: a lone byte
    /// that is not Unicode on unix, an unpaired surrogate on Windows.
    #[test]
    fn a_traversal_is_refused_even_when_the_path_is_not_text() {
        #[cfg(unix)]
        let (plain, dots) = {
            use std::os::unix::ffi::OsStrExt;
            (
                OsStr::from_bytes(b"/a/\xff/b").to_os_string(),
                OsStr::from_bytes(b"/a/\xff/../b").to_os_string(),
            )
        };
        #[cfg(windows)]
        let (plain, dots) = {
            use std::os::windows::ffi::OsStringExt;
            let w = |tail: &[u16]| {
                let mut v: Vec<u16> = r"C:\a\".encode_utf16().collect();
                v.push(0xD800);
                v.extend_from_slice(tail);
                std::ffi::OsString::from_wide(&v)
            };
            let utf16 = |s: &str| s.encode_utf16().collect::<Vec<u16>>();
            (w(&utf16(r"\b")), w(&utf16(r"\..\b")))
        };
        assert!(Path::new(&plain).to_str().is_none());
        assert!(is_lexically_canonical(Path::new(&plain)));
        assert!(!is_lexically_canonical(Path::new(&dots)));
    }

    /// Resolving a path can change how its volume is spelled without changing which
    /// volume it is: the long form of a drive names that same drive. Every other pair
    /// of spellings is a different shape — a device path, a network share, another
    /// drive — and stays refused, because only the one documented translation is known
    /// to preserve the object.
    #[test]
    fn one_volume_spelled_long_is_the_same_volume() {
        assert!(same_volume(Prefix::Disk(b'C'), Prefix::VerbatimDisk(b'C')));
        assert!(same_volume(Prefix::Disk(b'c'), Prefix::VerbatimDisk(b'C')));
        assert!(same_volume(
            Prefix::VerbatimDisk(b'C'),
            Prefix::VerbatimDisk(b'C')
        ));
        assert!(!same_volume(Prefix::Disk(b'C'), Prefix::VerbatimDisk(b'D')));
        assert!(!same_volume(Prefix::Disk(b'C'), Prefix::Disk(b'D')));
        assert!(!same_volume(
            Prefix::DeviceNS(OsStr::new("PhysicalDrive0")),
            Prefix::VerbatimDisk(b'C')
        ));
        assert!(!same_volume(
            Prefix::UNC(OsStr::new("server"), OsStr::new("share")),
            Prefix::VerbatimUNC(OsStr::new("server"), OsStr::new("share"))
        ));
    }

    /// The resolved path is compared with the asked-for one to catch a root that is
    /// really somewhere else. The comparison is over components, so the long spelling
    /// of the same drive passes, but the names after the volume must match exactly:
    /// a different directory is still a different directory however it is spelled.
    #[test]
    fn a_long_spelling_is_accepted_but_a_different_place_is_not() {
        assert!(same_resolved_path(Path::new("/a/b"), Path::new("/a/b")));
        assert!(!same_resolved_path(Path::new("/a/b"), Path::new("/a/c")));
        assert!(!same_resolved_path(Path::new("/a"), Path::new("/a/b")));
        #[cfg(windows)]
        {
            assert!(same_resolved_path(
                Path::new(r"C:\a\b"),
                Path::new(r"\\?\C:\a\b")
            ));
            assert!(!same_resolved_path(
                Path::new(r"C:\a\b"),
                Path::new(r"\\?\C:\a\c")
            ));
            assert!(!same_resolved_path(
                Path::new(r"C:\a\b"),
                Path::new(r"\\?\D:\a\b")
            ));
            assert!(!same_resolved_path(
                Path::new(r"\\server\share\a"),
                Path::new(r"\\?\UNC\server\share\a")
            ));
        }
    }

    #[test]
    fn a_file_is_not_accepted_as_a_root() {
        let d = Dummy::new("bfile");
        let bin = d.file("aigentry");
        let notdir = d.file("notadir");
        let err = resolve(&req(Some(notdir), bin, 3848), &StdFs).unwrap_err();
        assert_eq!(
            err,
            ResolveError::RootUnusable {
                name: "notadir".to_string(),
                reason: "is not a directory"
            }
        );
    }

    // --- A04-X: non-canonical input and a changed target are refused ---------------

    #[test]
    fn noncanonical_root_is_rejected_not_normalised() {
        let d = Dummy::new("x");
        let root = d.dir("rootA");
        let bin = d.file("aigentry");
        // Appended as text: on a verbatim (`\\?\`) path `join` resolves the `..` itself, and a
        // canonical root would be all that is left to check.
        let mut raw = root.into_os_string();
        for part in ["..", "rootA"] {
            raw.push(std::path::MAIN_SEPARATOR_STR);
            raw.push(part);
        }
        let sneaky = PathBuf::from(raw);
        assert!(
            sneaky.components().any(|c| c == Component::ParentDir),
            "the detour is gone before the root is checked"
        );
        let err = resolve(&req(Some(sneaky), bin, 3848), &StdFs).unwrap_err();
        assert_eq!(
            err,
            ResolveError::RootNotCanonical {
                name: "rootA".to_string()
            }
        );
    }

    /// The target is swapped after validation: `confirm_identity` must refuse, and no
    /// write happens on either side (this module performs no writes at all).
    #[cfg(unix)]
    #[test]
    fn root_replaced_after_validation_is_refused() {
        let d = Dummy::new("swap");
        let bin = d.file("aigentry");
        let real_a = d.dir("realA");
        let real_b = d.dir("realB");
        let link = d.0.join("live");
        std::os::unix::fs::symlink(&real_a, &link).unwrap();
        // A symlinked root is not the object that was named: refused up front.
        let err = resolve(&req(Some(link.clone()), bin.clone(), 3848), &StdFs).unwrap_err();
        assert_eq!(
            err,
            ResolveError::RootNotCanonical {
                name: "live".to_string()
            }
        );

        // A real directory validates, then is replaced by another one at the same path.
        let plan = resolve(&req(Some(real_a.clone()), bin, 3848), &StdFs).unwrap();
        plan.confirm_identity(&StdFs).unwrap();
        fs::remove_dir(&real_a).unwrap();
        fs::rename(&real_b, &real_a).unwrap();
        assert_eq!(
            plan.confirm_identity(&StdFs).unwrap_err(),
            ResolveError::RootChanged {
                name: "realA".to_string()
            }
        );
        assert!(
            plan.root_identity.is_strong(),
            "unix identity must be dev+ino"
        );
    }

    #[test]
    fn confirm_identity_detects_a_vanished_root() {
        let d = Dummy::new("gone");
        let root = d.dir("rootA");
        let bin = d.file("aigentry");
        let plan = resolve(&req(Some(root.clone()), bin, 3848), &StdFs).unwrap();
        fs::remove_dir(&root).unwrap();
        assert_eq!(
            plan.confirm_identity(&StdFs).unwrap_err(),
            ResolveError::RootChanged {
                name: "rootA".to_string()
            }
        );
    }

    // --- A04-R: cancelling one request leaves the other untouched ------------------

    #[test]
    fn cancelling_request_a_does_not_affect_request_b_or_the_next_default() {
        let d = Dummy::new("r");
        let root_a = d.dir("rootA");
        let root_b = d.dir("rootB");
        let bin = d.file("aigentry");
        let a = req(Some(root_a), bin.clone(), 5001);
        let b = req(Some(root_b.clone()), bin.clone(), 5002);

        a.cancel.cancel();
        assert_eq!(resolve(&a, &StdFs).unwrap_err(), ResolveError::Cancelled);
        assert!(
            !b.cancel.is_cancelled(),
            "cancellation leaked between requests"
        );

        let plan_b = resolve(&b, &StdFs).unwrap();
        assert_eq!(plan_b.root.value, root_b);
        assert_eq!(plan_b.port.value, 5002);

        // A later, independent request is unaffected too.
        let c = req(Some(root_b.clone()), bin, 5003);
        assert_eq!(resolve(&c, &StdFs).unwrap().port.value, 5003);
    }

    #[test]
    fn a_cancelled_request_produces_no_plan_and_touches_nothing() {
        let d = Dummy::new("rcancel");
        let root = d.dir("rootA");
        let bin = d.file("aigentry");
        let before = d.entries();
        let r = req(Some(root), bin, 3848);
        r.cancel.cancel();
        assert!(resolve(&r, &StdFs).is_err());
        assert_eq!(d.entries(), before);
    }

    // --- no process-global mutation -----------------------------------------------

    #[test]
    fn resolving_mutates_no_process_state() {
        let d = Dummy::new("global");
        let root = d.dir("rootA");
        let bin = d.file("aigentry");
        let env_before: Vec<(String, String)> = std::env::vars().collect();
        let cwd_before = std::env::current_dir().unwrap();
        let _ = resolve(&req(Some(root.clone()), bin.clone(), 3848), &StdFs).unwrap();
        let _ = resolve(&req(None, bin, 3848), &StdFs).unwrap_err();
        assert_eq!(std::env::vars().collect::<Vec<_>>(), env_before);
        assert_eq!(std::env::current_dir().unwrap(), cwd_before);
    }

    // --- error text never leaks a private path ------------------------------------

    #[test]
    fn errors_name_only_the_last_component_of_a_path() {
        let d = Dummy::new("leak");
        let bin = d.file("aigentry");
        let secret = d.0.join("private-dir").join("absent");
        let parent = d.0.to_string_lossy().into_owned();
        let cases = vec![
            resolve(&req(Some(secret), bin.clone(), 3848), &StdFs).unwrap_err(),
            resolve(
                &req(Some(PathBuf::from("rel/root")), bin.clone(), 3848),
                &StdFs,
            )
            .unwrap_err(),
            resolve(&req(None, bin.clone(), 3848), &StdFs).unwrap_err(),
            resolve(
                &req(Some(d.dir("rootA")), PathBuf::from("/no/such/bin"), 3848),
                &StdFs,
            )
            .unwrap_err(),
        ];
        for e in cases {
            let msg = e.to_string();
            assert!(!msg.contains(&parent), "error leaked a private path: {msg}");
            assert!(
                !msg.contains("private-dir"),
                "error leaked a private path: {msg}"
            );
            assert!(
                !msg.contains("/no/such"),
                "error leaked a private path: {msg}"
            );
        }
    }

    #[test]
    fn binary_must_be_explicit_and_a_real_file() {
        let d = Dummy::new("bin");
        let root = d.dir("rootA");
        let mut r = Request::empty()
            .with_root(Sourced::flag(root.clone()))
            .with_port(Sourced::flag(3848));
        assert_eq!(
            resolve(&r, &StdFs).unwrap_err(),
            ResolveError::BinaryUnusable {
                name: "<none>".to_string(),
                reason: "was not given"
            }
        );
        r = r.with_binary(Sourced::flag(root.clone()));
        assert_eq!(
            resolve(&r, &StdFs).unwrap_err(),
            ResolveError::BinaryUnusable {
                name: "rootA".to_string(),
                reason: "is not a regular file"
            }
        );
    }

    #[test]
    fn lexical_canonicality_rules() {
        assert!(is_lexically_canonical(Path::new("/a/b")));
        assert!(!is_lexically_canonical(Path::new("a/b")));
        assert!(!is_lexically_canonical(Path::new("/a/../b")));
        assert!(!is_lexically_canonical(Path::new("/a/./b")));
        assert!(!is_lexically_canonical(Path::new("/a//b")));
        assert!(!is_lexically_canonical(Path::new("/a/b/")));
    }
}
