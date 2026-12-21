//! B02 — the command-line router's decision kernel.
//!
//! Given the words of a command line, whether a terminal is attached, and an
//! explicit port or workspace where one was stated, this module answers one
//! question: *which single route does this invocation belong to, with what exit
//! status, and on which output channel does its message go?*
//!
//! It executes nothing, starts nothing, spawns nothing, reads no environment
//! and no clock. Rendering the help text, printing the message, resolving a
//! binary and actually starting a service all stay with the command-line owner;
//! this kernel only decides. Anything overlapping F05 (setup and
//! project-creation commands) is deliberately absent: `setup` and `gui` are
//! not words this router knows, and in particular they are never aliases of an
//! existing service command.
//!
//! The command set, exit values and default service are those of the existing
//! hub router, captured as B02-CH characterization; where the measured
//! behaviour and the B02 contract disagree, the disagreement is named in the
//! tests rather than silently preserved.

use std::fmt;

/// Whether a terminal is attached to the invocation.
///
/// It never changes which route is chosen — only whether a confirmation can be
/// obtained interactively at all.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Terminal {
    /// A human can be asked.
    Attached,
    /// Nobody can be asked: a confirmation must already have been stated.
    Detached,
}

/// The output channel a route's message belongs to.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Channel {
    /// The answer a caller asked for.
    Stdout,
    /// A refusal, a progress note or a confirmation prompt.
    Stderr,
    /// The sub-command owns the streams; this router writes nothing.
    Inherited,
}

/// The exit status of the invocation, in the vocabulary the CLI already uses.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Exit {
    Ok,
    Failed,
    Usage,
    NotInstalled,
    Refused,
    OwnerAction,
    UnsupportedOs,
    Inconclusive,
    /// Decided by the sub-command that runs, not by this router.
    FromSubCommand,
}

impl Exit {
    /// The numeric status, or `None` when the sub-command decides it.
    #[must_use]
    pub fn code(self) -> Option<u8> {
        Some(match self {
            Exit::Ok => 0,
            Exit::Failed => 1,
            Exit::Usage => 2,
            Exit::NotInstalled => 3,
            Exit::Refused => 4,
            Exit::OwnerAction => 5,
            Exit::UnsupportedOs => 6,
            Exit::Inconclusive => 7,
            Exit::FromSubCommand => return None,
        })
    }
}

/// A component this CLI knows. Closed on purpose: an unknown word is a refusal,
/// never a guess.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum Component {
    Aterm,
    Telepty,
    Devkit,
    Brain,
    Deliberation,
    Orchestrator,
    Logger,
}

impl Component {
    /// The word that names this component on the command line.
    #[must_use]
    pub fn word(self) -> &'static str {
        match self {
            Component::Aterm => "aterm",
            Component::Telepty => "telepty",
            Component::Devkit => "devkit",
            Component::Brain => "brain",
            Component::Deliberation => "deliberation",
            Component::Orchestrator => "orchestrator",
            Component::Logger => "logger",
        }
    }

    fn from_word(word: &str) -> Option<Self> {
        [
            Component::Aterm,
            Component::Telepty,
            Component::Devkit,
            Component::Brain,
            Component::Deliberation,
            Component::Orchestrator,
            Component::Logger,
        ]
        .into_iter()
        .find(|c| c.word() == word)
    }

    /// Whether this component has a command of its own that a human runs.
    /// `Deliberation` has none: it is reached only through a named sub-word.
    #[must_use]
    pub fn has_own_command(self) -> bool {
        !matches!(self, Component::Deliberation)
    }

    /// The sub-words this component accepts, in command-table order.
    #[must_use]
    pub fn sub_words(self) -> &'static [&'static str] {
        match self {
            Component::Deliberation => &["doctor", "install"],
            _ => &[],
        }
    }
}

impl fmt::Display for Component {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.word())
    }
}

/// A service this CLI can be asked to start or restart.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Service {
    Telepty,
    Orchestrator,
}

impl Service {
    /// The component the service belongs to.
    #[must_use]
    pub fn component(self) -> Component {
        match self {
            Service::Telepty => Component::Telepty,
            Service::Orchestrator => Component::Orchestrator,
        }
    }

    fn from_component(c: Component) -> Option<Self> {
        match c {
            Component::Telepty => Some(Service::Telepty),
            Component::Orchestrator => Some(Service::Orchestrator),
            _ => None,
        }
    }
}

/// The one service `start` means when no target was named. `restart` has no
/// such default and never acquires one.
pub const DEFAULT_START_TARGET: Service = Service::Telepty;

/// The service operations this router plans.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ServiceOp {
    Start,
    Restart,
}

impl ServiceOp {
    fn word(self) -> &'static str {
        match self {
            ServiceOp::Start => "start",
            ServiceOp::Restart => "restart",
        }
    }
}

/// Whether the router may hand a plan straight to the service owner.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Confirmation {
    /// This operation needs no confirmation.
    NotNeeded,
    /// A confirmation was stated on the command line.
    Granted,
    /// The owner must obtain a confirmation before acting.
    Required,
}

/// A port as the caller stated it. The kernel never reads one from anywhere.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub enum PortChoice {
    /// No port was stated; the owner resolves its own default.
    #[default]
    Unstated,
    /// The caller stated this port.
    Stated(u16),
}

/// The read-only questions this CLI answers.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum QueryKind {
    /// Components and service state. Always succeeds.
    Status,
    /// Health checks. May report failure or an inconclusive result.
    Doctor,
}

/// A read-only query route.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Query {
    pub kind: QueryKind,
    /// Machine-readable rendering was asked for.
    pub json: bool,
    pub port: PortChoice,
    /// A workspace, verbatim as stated. The kernel does not touch the path.
    pub workspace: Option<String>,
    /// `doctor --timeout` in milliseconds, when stated.
    pub budget_ms: Option<u32>,
}

/// A planned service operation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ServicePlan {
    pub op: ServiceOp,
    pub target: Service,
    /// Whether the target came from the command line or from the `start`
    /// default. A restart target is always `Named`.
    pub target_named: bool,
    pub port: PortChoice,
    pub workspace: Option<String>,
    pub confirmation: Confirmation,
}

impl ServicePlan {
    /// Whether the service owner may act on this plan without asking first.
    ///
    /// A restart is never actionable unless its target was named on the command
    /// line *and* a confirmation was stated.
    #[must_use]
    pub fn actionable(&self) -> bool {
        match self.op {
            ServiceOp::Start => self.confirmation != Confirmation::Required,
            ServiceOp::Restart => self.target_named && self.confirmation == Confirmation::Granted,
        }
    }
}

/// A sub-command route: a component's own command with the remaining words.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SubCommand {
    pub component: Component,
    /// The sub-word that selected the command, when the component has any.
    pub sub: Option<&'static str>,
    /// Every remaining word, in the order it was given, uninterpreted.
    pub args: Vec<String>,
}

/// Which help was asked for. Rendering the text is not this kernel's business.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HelpTopic {
    /// The whole command table.
    Overview,
    /// One verb.
    Verb(&'static str),
    /// One component.
    Component(Component),
}

/// What an invocation causes to run. `Nothing` is the honest answer for help
/// and for a component named with no words after it: today's router prints a
/// summary and runs no installer.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Runs {
    /// No process, no service, no installer.
    Nothing,
    /// The component's own command.
    Component(Component),
    /// A service operation, subject to `ServicePlan::actionable`.
    Service(Service),
}

impl Runs {
    /// Every value that can cross the wire, in a fixed order. Kept complete by
    /// [`Runs::name`], whose match has no default arm: a new variant here, in
    /// [`Component`] or in [`Service`] fails to compile until it is named, and
    /// the table test then fails until it is listed.
    pub const ALL: [Runs; 10] = [
        Runs::Nothing,
        Runs::Component(Component::Aterm),
        Runs::Component(Component::Telepty),
        Runs::Component(Component::Devkit),
        Runs::Component(Component::Brain),
        Runs::Component(Component::Deliberation),
        Runs::Component(Component::Orchestrator),
        Runs::Component(Component::Logger),
        Runs::Service(Service::Telepty),
        Runs::Service(Service::Orchestrator),
    ];

    /// The stable name this value crosses the wire under.
    ///
    /// The lib owner's route renders what an invocation runs, and it renders it
    /// from `Debug`, which makes every variant name part of the op's output: a
    /// rename in this kernel would silently change what callers read. These
    /// names are the kernel's own, they are **exactly** the strings that route
    /// produces today, and they do not follow a rename.
    ///
    /// One arm per reachable value and no default arm, so adding a variant —
    /// here, to [`Component`] or to [`Service`] — fails to compile until it is
    /// given a name.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Runs::Nothing => "nothing",
            Runs::Component(Component::Aterm) => "component(aterm)",
            Runs::Component(Component::Telepty) => "component(telepty)",
            Runs::Component(Component::Devkit) => "component(devkit)",
            Runs::Component(Component::Brain) => "component(brain)",
            Runs::Component(Component::Deliberation) => "component(deliberation)",
            Runs::Component(Component::Orchestrator) => "component(orchestrator)",
            Runs::Component(Component::Logger) => "component(logger)",
            Runs::Service(Service::Telepty) => "service(telepty)",
            Runs::Service(Service::Orchestrator) => "service(orchestrator)",
        }
    }
}

/// Why an invocation was refused. Closed, and never carries a value.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    /// The first word names neither a verb nor a component.
    UnknownCommand,
    UnknownOption,
    OptionNeedsValue,
    OptionTakesNoValue,
    UnexpectedArgument,
    /// `restart` with no service named.
    MissingServiceTarget,
    /// The named target has no such operation.
    NoSuchOperation,
    /// `--workspace` was given where it does not apply.
    WorkspaceNotApplicable,
    /// A confirmation flag was given where it does not apply.
    ConfirmationNotApplicable,
    /// `help <topic>` naming nothing this CLI knows.
    NoSuchHelpTopic,
    /// A numeric option outside its permitted range, or not a number.
    ValueOutOfRange,
    /// A component with no command of its own, named without a sub-word.
    SubWordRequired,
}

impl Refusal {
    /// Every refusal that can cross the wire, in declaration order. Kept
    /// complete by [`Refusal::name`] exactly as [`Runs::ALL`] is.
    pub const ALL: [Refusal; 12] = [
        Refusal::UnknownCommand,
        Refusal::UnknownOption,
        Refusal::OptionNeedsValue,
        Refusal::OptionTakesNoValue,
        Refusal::UnexpectedArgument,
        Refusal::MissingServiceTarget,
        Refusal::NoSuchOperation,
        Refusal::WorkspaceNotApplicable,
        Refusal::ConfirmationNotApplicable,
        Refusal::NoSuchHelpTopic,
        Refusal::ValueOutOfRange,
        Refusal::SubWordRequired,
    ];

    /// The stable name this refusal crosses the wire under.
    ///
    /// Same contract as [`Runs::name`]: the lib owner's route renders
    /// `usage.refusal` from `Debug` and the acceptance suite asserts those
    /// strings, so the name is part of the op's output rather than a detail of
    /// this type. Exactly the strings rendered today, one arm per variant, no
    /// default arm.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Refusal::UnknownCommand => "UnknownCommand",
            Refusal::UnknownOption => "UnknownOption",
            Refusal::OptionNeedsValue => "OptionNeedsValue",
            Refusal::OptionTakesNoValue => "OptionTakesNoValue",
            Refusal::UnexpectedArgument => "UnexpectedArgument",
            Refusal::MissingServiceTarget => "MissingServiceTarget",
            Refusal::NoSuchOperation => "NoSuchOperation",
            Refusal::WorkspaceNotApplicable => "WorkspaceNotApplicable",
            Refusal::ConfirmationNotApplicable => "ConfirmationNotApplicable",
            Refusal::NoSuchHelpTopic => "NoSuchHelpTopic",
            Refusal::ValueOutOfRange => "ValueOutOfRange",
            Refusal::SubWordRequired => "SubWordRequired",
        }
    }
}

/// A usage refusal: the reason, at most the one offending word, and the syntax
/// that *is* allowed.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Usage {
    pub refusal: Refusal,
    /// At most the single offending word, and for an option-shaped word only
    /// its *name*: everything from the first `=` on is a value the caller
    /// supplied, and a value is never echoed. A word that is not option-shaped
    /// is echoed as the one word it is. Either way the echo is truncated to
    /// [`MAX_ECHO_BYTES`], so no refusal can be made arbitrarily long by
    /// making the offending word long.
    pub offending: Option<String>,
    /// The allowed syntax for what the caller was trying to do. Never empty.
    pub syntax: &'static str,
}

/// Exactly one route, or a usage refusal.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Routed {
    Help(HelpTopic),
    Query(Query),
    Service(ServicePlan),
    SubCommand(SubCommand),
    Usage(Usage),
}

/// The whole answer: one route, one status, one channel.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Decision {
    pub routed: Routed,
    pub exit: Exit,
    pub channel: Channel,
}

impl Decision {
    /// What this invocation causes to run.
    #[must_use]
    pub fn runs(&self) -> Runs {
        match &self.routed {
            Routed::SubCommand(s) => Runs::Component(s.component),
            Routed::Service(p) => Runs::Service(p.target),
            Routed::Help(_) | Routed::Query(_) | Routed::Usage(_) => Runs::Nothing,
        }
    }

    /// Whether this invocation was refused.
    #[must_use]
    pub fn is_usage_error(&self) -> bool {
        matches!(self.routed, Routed::Usage(_))
    }
}

/// One invocation. Everything the kernel is allowed to know.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Invocation {
    /// The words after the program name, in the order given.
    pub args: Vec<String>,
    pub terminal: Terminal,
}

impl Invocation {
    /// A detached invocation of `args`.
    #[must_use]
    pub fn new<I, S>(args: I, terminal: Terminal) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Invocation {
            args: args.into_iter().map(Into::into).collect(),
            terminal,
        }
    }
}

const STATUS_SYNTAX: &str = "aigentry [status] [--json] [--port N] [--workspace PATH]";
const DOCTOR_SYNTAX: &str = "aigentry doctor [--json] [--timeout MS] [--port N] [--workspace PATH]";
const START_SYNTAX: &str = "aigentry start [telepty|orchestrator] [--port N] [--workspace PATH]";
const RESTART_SYNTAX: &str =
    "aigentry restart <telepty|orchestrator> [--port N] [--yes] [--workspace PATH]";
const HELP_SYNTAX: &str = "aigentry help [verb|component]";
const TOP_SYNTAX: &str = "aigentry <status|doctor|start|restart|version|help|component> [args…]";

/// The most bytes of an offending word a refusal will ever echo.
///
/// 64 bytes: long enough for any word in this router's own vocabulary (the
/// longest allowed option is `--workspace`, and the longest component word is
/// `deliberation`), short enough that a refusal stays one line. A word longer
/// than this is cut at a UTF-8 boundary, never split through a character.
pub const MAX_ECHO_BYTES: usize = 64;

/// The part of an offending word a refusal may echo.
///
/// An option-shaped word (`-y`, `--port`, `--workspace=/Users/x/secret`) is
/// reduced to its name: `=` and everything after it is a value the caller
/// supplied, and values never appear in a message. Anything else is the word
/// itself. The result is then bounded by [`MAX_ECHO_BYTES`].
fn echoable(word: &str) -> String {
    let named = if word.starts_with('-') {
        match word.find('=') {
            Some(at) => &word[..at],
            None => word,
        }
    } else {
        word
    };
    let mut end = named.len().min(MAX_ECHO_BYTES);
    while end > 0 && !named.is_char_boundary(end) {
        end -= 1;
    }
    named[..end].to_string()
}

/// The largest `doctor --timeout` the CLI accepts, in milliseconds.
pub const MAX_BUDGET_MS: u32 = 60_000;

#[derive(Clone, Copy, Eq, PartialEq)]
enum Verb {
    Status,
    Doctor,
    Start,
    Restart,
    Version,
    Help,
}

impl Verb {
    fn from_word(word: &str) -> Option<Self> {
        Some(match word {
            "status" | "s" => Verb::Status,
            "doctor" => Verb::Doctor,
            "start" => Verb::Start,
            "restart" => Verb::Restart,
            "version" | "-v" | "--version" => Verb::Version,
            "help" | "-h" | "--help" => Verb::Help,
            _ => return None,
        })
    }

    fn name(self) -> &'static str {
        match self {
            Verb::Status => "status",
            Verb::Doctor => "doctor",
            Verb::Start => "start",
            Verb::Restart => "restart",
            Verb::Version => "version",
            Verb::Help => "help",
        }
    }

    fn syntax(self) -> &'static str {
        match self {
            Verb::Status => STATUS_SYNTAX,
            Verb::Doctor => DOCTOR_SYNTAX,
            Verb::Start => START_SYNTAX,
            Verb::Restart => RESTART_SYNTAX,
            Verb::Version | Verb::Help => HELP_SYNTAX,
        }
    }
}

fn refuse(refusal: Refusal, offending: Option<&str>, syntax: &'static str) -> Decision {
    Decision {
        routed: Routed::Usage(Usage {
            refusal,
            // Every refusal in this module goes through here, so the echo
            // rule is applied once and cannot be forgotten at a call site.
            offending: offending.map(echoable),
            syntax,
        }),
        exit: Exit::Usage,
        channel: Channel::Stderr,
    }
}

/// Flags gathered from one verb's words.
#[derive(Default)]
struct Flags {
    json: bool,
    yes: bool,
    port: Option<String>,
    workspace: Option<String>,
    timeout: Option<String>,
}

enum Parsed {
    Ok {
        flags: Flags,
        positionals: Vec<String>,
    },
    Refused(Decision),
}

/// Split one verb's words into flags and positionals. Pure, and independent of
/// every other invocation: nothing is carried in or out but these words.
fn parse_flags(verb: Verb, words: &[String]) -> Parsed {
    let mut flags = Flags::default();
    let mut positionals = Vec::new();
    let syntax = verb.syntax();
    let mut i = 0;
    while i < words.len() {
        let word = &words[i];
        if !word.starts_with('-') || word == "-" {
            positionals.push(word.clone());
            i += 1;
            continue;
        }
        let (name, inline): (&str, Option<&str>) = if word == "-y" {
            ("yes", None)
        } else {
            match word.strip_prefix("--") {
                Some(body) if !body.is_empty() => match body.split_once('=') {
                    Some((n, v)) => (n, Some(v)),
                    None => (body, None),
                },
                _ => return Parsed::Refused(refuse(Refusal::UnknownOption, Some(word), syntax)),
            }
        };
        let takes_value = matches!(name, "port" | "workspace" | "timeout");
        let permitted = match verb {
            Verb::Status => matches!(name, "json" | "port" | "workspace"),
            Verb::Doctor => matches!(name, "json" | "timeout" | "port" | "workspace"),
            Verb::Start => matches!(name, "port" | "workspace"),
            Verb::Restart => matches!(name, "port" | "workspace" | "yes"),
            Verb::Version | Verb::Help => false,
        };
        if !permitted {
            return Parsed::Refused(refuse(Refusal::UnknownOption, Some(word), syntax));
        }
        if takes_value {
            let value = match inline {
                Some(v) => {
                    i += 1;
                    v.to_string()
                }
                None => {
                    let Some(v) = words.get(i + 1) else {
                        return Parsed::Refused(refuse(
                            Refusal::OptionNeedsValue,
                            Some(word),
                            syntax,
                        ));
                    };
                    i += 2;
                    v.clone()
                }
            };
            if value.is_empty() {
                return Parsed::Refused(refuse(Refusal::OptionNeedsValue, Some(word), syntax));
            }
            let slot = match name {
                "port" => &mut flags.port,
                "workspace" => &mut flags.workspace,
                _ => &mut flags.timeout,
            };
            *slot = Some(value);
        } else {
            if inline.is_some() {
                return Parsed::Refused(refuse(Refusal::OptionTakesNoValue, Some(word), syntax));
            }
            match name {
                "json" => flags.json = true,
                _ => flags.yes = true,
            }
            i += 1;
        }
    }
    Parsed::Ok { flags, positionals }
}

fn port_choice(stated: &Option<String>, syntax: &'static str) -> Result<PortChoice, Decision> {
    match stated {
        None => Ok(PortChoice::Unstated),
        Some(text) => match text.parse::<u16>() {
            Ok(n) if n >= 1 => Ok(PortChoice::Stated(n)),
            _ => Err(refuse(Refusal::ValueOutOfRange, Some("--port"), syntax)),
        },
    }
}

/// Route one invocation.
///
/// Exactly one of help, a read-only query, a service operation or a named
/// sub-command comes back, or a usage refusal with status 2 and the allowed
/// syntax. Nothing is executed, started or read from the environment, and no
/// state survives the call: two identical invocations always decide the same
/// way, and no earlier selection or confirmation can reach a later one.
#[must_use]
pub fn route(invocation: &Invocation) -> Decision {
    let args = &invocation.args;
    let Some(first) = args.first() else {
        return query_decision(QueryKind::Status, Flags::default(), STATUS_SYNTAX)
            .unwrap_or_else(|d| d);
    };

    let (verb, words): (Verb, &[String]) = match Verb::from_word(first) {
        Some(v) => (v, &args[1..]),
        None => {
            if let Some(component) = Component::from_word(first) {
                return sub_command_decision(component, &args[1..]);
            }
            if first.starts_with('-') {
                // A leading option with no verb is a status query, as today.
                (Verb::Status, &args[..])
            } else {
                // An unknown word is never read as the default service start.
                return refuse(Refusal::UnknownCommand, Some(first), TOP_SYNTAX);
            }
        }
    };

    let (flags, positionals) = match parse_flags(verb, words) {
        Parsed::Ok { flags, positionals } => (flags, positionals),
        Parsed::Refused(d) => return d,
    };
    let syntax = verb.syntax();
    let max_positionals = usize::from(matches!(verb, Verb::Start | Verb::Restart | Verb::Help));
    if positionals.len() > max_positionals {
        return refuse(
            Refusal::UnexpectedArgument,
            Some(&positionals[max_positionals]),
            syntax,
        );
    }
    let named = positionals.first().cloned();

    match verb {
        Verb::Status => query_decision(QueryKind::Status, flags, syntax).unwrap_or_else(|d| d),
        Verb::Doctor => query_decision(QueryKind::Doctor, flags, syntax).unwrap_or_else(|d| d),
        Verb::Version => Decision {
            routed: Routed::Help(HelpTopic::Verb("version")),
            exit: Exit::Ok,
            channel: Channel::Stdout,
        },
        Verb::Help => help_decision(named.as_deref()),
        Verb::Start | Verb::Restart => service_decision(
            invocation,
            if verb == Verb::Start {
                ServiceOp::Start
            } else {
                ServiceOp::Restart
            },
            named.as_deref(),
            &flags,
            syntax,
        ),
    }
}

fn query_decision(
    kind: QueryKind,
    flags: Flags,
    syntax: &'static str,
) -> Result<Decision, Decision> {
    let port = port_choice(&flags.port, syntax)?;
    let budget_ms = match (&flags.timeout, kind) {
        (None, _) => None,
        (Some(text), QueryKind::Doctor) => match text.parse::<u32>() {
            Ok(ms) if (1..=MAX_BUDGET_MS).contains(&ms) => Some(ms),
            _ => return Err(refuse(Refusal::ValueOutOfRange, Some("--timeout"), syntax)),
        },
        (Some(_), QueryKind::Status) => {
            return Err(refuse(Refusal::UnknownOption, Some("--timeout"), syntax))
        }
    };
    Ok(Decision {
        routed: Routed::Query(Query {
            kind,
            json: flags.json,
            port,
            workspace: flags.workspace,
            budget_ms,
        }),
        exit: match kind {
            // A read-only status is always a result; doctor's verdict is the
            // check owner's to decide, so the router states no number for it.
            QueryKind::Status => Exit::Ok,
            QueryKind::Doctor => Exit::FromSubCommand,
        },
        channel: Channel::Stdout,
    })
}

fn help_decision(topic: Option<&str>) -> Decision {
    let Some(word) = topic else {
        return Decision {
            routed: Routed::Help(HelpTopic::Overview),
            exit: Exit::Ok,
            channel: Channel::Stdout,
        };
    };
    if let Some(verb) = Verb::from_word(word) {
        return Decision {
            routed: Routed::Help(HelpTopic::Verb(verb.name())),
            exit: Exit::Ok,
            channel: Channel::Stdout,
        };
    }
    if let Some(component) = Component::from_word(word) {
        return Decision {
            routed: Routed::Help(HelpTopic::Component(component)),
            exit: Exit::Ok,
            channel: Channel::Stdout,
        };
    }
    refuse(Refusal::NoSuchHelpTopic, Some(word), HELP_SYNTAX)
}

fn service_decision(
    invocation: &Invocation,
    op: ServiceOp,
    named: Option<&str>,
    flags: &Flags,
    syntax: &'static str,
) -> Decision {
    let target_named = named.is_some();
    let target = match named {
        None => match op {
            ServiceOp::Start => DEFAULT_START_TARGET,
            // A restart target is never defaulted and never inferred.
            ServiceOp::Restart => {
                return refuse(Refusal::MissingServiceTarget, None, RESTART_SYNTAX)
            }
        },
        Some(word) => match Component::from_word(word).and_then(Service::from_component) {
            Some(service) => service,
            None => {
                let refusal = if Component::from_word(word).is_some() {
                    Refusal::NoSuchOperation
                } else {
                    Refusal::UnknownCommand
                };
                return refuse(refusal, Some(word), syntax);
            }
        },
    };
    if flags.workspace.is_some() && target != Service::Orchestrator {
        return refuse(Refusal::WorkspaceNotApplicable, Some("--workspace"), syntax);
    }
    if flags.yes && target != Service::Telepty {
        return refuse(Refusal::ConfirmationNotApplicable, Some("--yes"), syntax);
    }
    if flags.yes && op != ServiceOp::Restart {
        return refuse(Refusal::ConfirmationNotApplicable, Some("--yes"), syntax);
    }
    let port = match port_choice(&flags.port, syntax) {
        Ok(p) => p,
        Err(d) => return d,
    };
    let confirmation = match op {
        ServiceOp::Start => Confirmation::NotNeeded,
        ServiceOp::Restart if flags.yes => Confirmation::Granted,
        // Nobody to ask, and nothing stated: the owner must still obtain one.
        ServiceOp::Restart => {
            let _ = invocation.terminal;
            Confirmation::Required
        }
    };
    Decision {
        routed: Routed::Service(ServicePlan {
            op,
            target,
            target_named,
            port,
            workspace: flags.workspace.clone(),
            confirmation,
        }),
        exit: Exit::FromSubCommand,
        channel: Channel::Stderr,
    }
}

fn sub_command_decision(component: Component, rest: &[String]) -> Decision {
    if rest.is_empty() {
        // A component named with no words is a description of it, not a run:
        // no installer, no interface, nothing started.
        return Decision {
            routed: Routed::Help(HelpTopic::Component(component)),
            exit: Exit::Ok,
            channel: Channel::Stdout,
        };
    }
    let subs = component.sub_words();
    let (sub, args) = match subs.iter().find(|s| **s == rest[0]) {
        Some(s) => (Some(*s), rest[1..].to_vec()),
        None => {
            if !component.has_own_command() {
                return refuse(
                    Refusal::SubWordRequired,
                    Some(&rest[0]),
                    "aigentry deliberation <doctor|install> [args…]",
                );
            }
            (None, rest.to_vec())
        }
    };
    Decision {
        routed: Routed::SubCommand(SubCommand {
            component,
            sub,
            args,
        }),
        exit: Exit::FromSubCommand,
        channel: Channel::Inherited,
    }
}

/// The allowed top-level syntax, for a caller that has to show it.
#[must_use]
pub fn allowed_syntax() -> &'static str {
    TOP_SYNTAX
}

/// The syntax of one service operation, for a caller that has to show it.
#[must_use]
pub fn service_syntax(op: ServiceOp) -> &'static str {
    match op {
        ServiceOp::Start => START_SYNTAX,
        ServiceOp::Restart => RESTART_SYNTAX,
    }
}

/// The word one service operation is spelled with.
#[must_use]
pub fn service_word(op: ServiceOp) -> &'static str {
    op.word()
}
