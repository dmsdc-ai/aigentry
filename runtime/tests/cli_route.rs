//! B02 — the command-line router's decision kernel.
//!
//! `ch_*` cases are characterization: they record what the existing hub router
//! does today, measured from `lib/commands.js` and `lib/registry.js` by calling
//! the pure `parseArgs` and the side-effect-free refusal paths of `run`. A
//! passing `ch_*` case proves nothing about the contract; it pins behaviour so
//! a later change has to be deliberate. Where today's behaviour and the B02
//! contract disagree, the `ch_*` case says so in its name and doc.

use aigentry_runtime::cli_route::{
    allowed_syntax, route, Channel, Component, Confirmation, Decision, Exit, HelpTopic, Invocation,
    PortChoice, QueryKind, Refusal, Routed, Runs, Service, ServiceOp, Terminal,
    DEFAULT_START_TARGET, MAX_BUDGET_MS, MAX_ECHO_BYTES,
};

fn at_terminal(args: &[&str]) -> Decision {
    route(&Invocation::new(args.iter().copied(), Terminal::Attached))
}

fn detached(args: &[&str]) -> Decision {
    route(&Invocation::new(args.iter().copied(), Terminal::Detached))
}

fn usage_of(d: &Decision) -> (Refusal, Option<String>, &'static str) {
    match &d.routed {
        Routed::Usage(u) => (u.refusal, u.offending.clone(), u.syntax),
        other => panic!("expected a usage refusal, got {other:?}"),
    }
}

fn plan_of(d: &Decision) -> &aigentry_runtime::cli_route::ServicePlan {
    match &d.routed {
        Routed::Service(p) => p,
        other => panic!("expected a service plan, got {other:?}"),
    }
}

fn sub_of(d: &Decision) -> &aigentry_runtime::cli_route::SubCommand {
    match &d.routed {
        Routed::SubCommand(s) => s,
        other => panic!("expected a sub-command, got {other:?}"),
    }
}

// ── B02-CH — measured, not endorsed ─────────────────────────────────────────

/// Measured: `DEFAULT_SERVICE` is `telepty`, and `aigentry start` with no
/// target plans it. `restart` has no default at all.
#[test]
fn ch_start_defaults_to_telepty_and_restart_has_no_default() {
    assert_eq!(DEFAULT_START_TARGET, Service::Telepty);
    let d = detached(&["start"]);
    let plan = plan_of(&d);
    assert_eq!(plan.op, ServiceOp::Start);
    assert_eq!(plan.target, Service::Telepty);
    assert!(!plan.target_named, "the default target was not named");
    assert!(plan.actionable());

    let d = detached(&["restart"]);
    assert_eq!(usage_of(&d).0, Refusal::MissingServiceTarget);
}

/// Measured: `aigentry restart` with no target writes to stderr and exits 2.
#[test]
fn ch_restart_with_no_target_is_usage_two_on_stderr() {
    let d = detached(&["restart"]);
    assert_eq!(d.exit, Exit::Usage);
    assert_eq!(d.exit.code(), Some(2));
    assert_eq!(d.channel, Channel::Stderr);
    assert_eq!(d.runs(), Runs::Nothing);
}

/// Measured: for a component route, every word after the component — including
/// `--` and everything after it — reaches the sub-command untouched and in
/// order. The hub's `parseArgs` returns
/// `rest: ["--","--port","9","x y"]` for `telepty -- --port 9 "x y"`.
#[test]
fn ch_arguments_after_a_double_dash_pass_through_in_order() {
    let d = detached(&["telepty", "--", "--port", "9", "x y"]);
    let s = sub_of(&d);
    assert_eq!(s.component, Component::Telepty);
    assert_eq!(s.sub, None);
    assert_eq!(s.args, vec!["--", "--port", "9", "x y"]);
    assert_eq!(d.exit, Exit::FromSubCommand);
    assert_eq!(
        d.exit.code(),
        None,
        "the sub-command decides its own status"
    );
    assert_eq!(d.channel, Channel::Inherited);
}

/// Measured: the exit table is 0 ok · 1 failed · 2 usage · 3 not installed ·
/// 4 refused · 5 owner action · 6 unsupported OS · 7 inconclusive.
#[test]
fn ch_exit_values_are_the_existing_table() {
    assert_eq!(Exit::Ok.code(), Some(0));
    assert_eq!(Exit::Failed.code(), Some(1));
    assert_eq!(Exit::Usage.code(), Some(2));
    assert_eq!(Exit::NotInstalled.code(), Some(3));
    assert_eq!(Exit::Refused.code(), Some(4));
    assert_eq!(Exit::OwnerAction.code(), Some(5));
    assert_eq!(Exit::UnsupportedOs.code(), Some(6));
    assert_eq!(Exit::Inconclusive.code(), Some(7));
}

/// Measured and *not* endorsed: today an unknown first word exits **1** with
/// `"  Unknown command: frobnicate\n  Run: aigentry help\n"` — no allowed
/// syntax, and the failure category of a run rather than of a usage error.
/// B02-X asks for a refusal that shows the allowed syntax; the kernel answers
/// 2 and carries the syntax. This case records the gap the owner must close
/// when it adopts the kernel.
#[test]
fn ch_today_an_unknown_word_exits_one_without_syntax() {
    let measured_exit_today = 1u8;
    let measured_message_today = "  Unknown command: frobnicate\n  Run: aigentry help\n";
    assert!(
        !measured_message_today.contains("aigentry <status|"),
        "today's message shows no allowed syntax"
    );
    let d = detached(&["frobnicate", "--port", "1"]);
    assert_eq!(
        d.exit.code(),
        Some(2),
        "the kernel answers a usage error, not {measured_exit_today}"
    );
    assert_ne!(d.exit.code(), Some(measured_exit_today));
}

/// Measured: naming a component with no further words prints its summary and
/// runs nothing — in particular `aigentry devkit` does not run setup, despite
/// the registry note that the devkit binary with no arguments would.
#[test]
fn ch_a_component_named_alone_runs_nothing() {
    for word in ["devkit", "telepty", "aterm", "brain"] {
        let d = detached(&[word]);
        assert_eq!(d.runs(), Runs::Nothing, "{word} alone must run nothing");
        assert_eq!(d.exit, Exit::Ok);
        assert_eq!(d.channel, Channel::Stdout);
    }
}

// ── B02-N — the normal routes ───────────────────────────────────────────────

/// `aigentry telepty --help` selects the component's own command and leaves the
/// output channel to it. No installer and no interface launch is planned: the
/// route runs the component's command and nothing else.
#[test]
fn n_sub_command_help_keeps_its_existing_channel_and_launches_nothing() {
    let d = at_terminal(&["telepty", "--help"]);
    let s = sub_of(&d);
    assert_eq!(s.component, Component::Telepty);
    assert_eq!(s.args, vec!["--help"]);
    assert_eq!(d.channel, Channel::Inherited);
    assert_eq!(d.runs(), Runs::Component(Component::Telepty));
    assert_ne!(d.runs(), Runs::Component(Component::Devkit));
    assert_ne!(d.runs(), Runs::Component(Component::Aterm));
    assert!(!matches!(d.routed, Routed::Service(_)));
}

/// `aigentry help <component>` is this CLI's own help: stdout, exit 0, nothing
/// runs — the installer component included.
#[test]
fn n_help_for_a_component_is_stdout_and_runs_nothing() {
    let d = at_terminal(&["help", "devkit"]);
    assert_eq!(
        d.routed,
        Routed::Help(HelpTopic::Component(Component::Devkit))
    );
    assert_eq!(d.exit, Exit::Ok);
    assert_eq!(d.channel, Channel::Stdout);
    assert_eq!(d.runs(), Runs::Nothing);
}

/// No words at all is the read-only status query, on stdout, exit 0.
#[test]
fn n_no_words_is_the_read_only_status_query() {
    let d = detached(&[]);
    match &d.routed {
        Routed::Query(q) => {
            assert_eq!(q.kind, QueryKind::Status);
            assert!(!q.json);
            assert_eq!(q.port, PortChoice::Unstated);
            assert_eq!(q.workspace, None);
        }
        other => panic!("expected a status query, got {other:?}"),
    }
    assert_eq!(d.exit, Exit::Ok);
    assert_eq!(d.channel, Channel::Stdout);
    assert_eq!(d.runs(), Runs::Nothing);
}

/// A stated port and workspace arrive verbatim; the kernel resolves neither.
#[test]
fn n_a_stated_port_and_workspace_arrive_verbatim() {
    let d = detached(&["status", "--json", "--port", "8899", "--workspace", "/w s"]);
    match &d.routed {
        Routed::Query(q) => {
            assert!(q.json);
            assert_eq!(q.port, PortChoice::Stated(8899));
            assert_eq!(q.workspace.as_deref(), Some("/w s"));
        }
        other => panic!("expected a query, got {other:?}"),
    }
}

/// `doctor --timeout` is bounded, and its verdict is the check owner's.
#[test]
fn n_doctor_states_a_bounded_budget_and_defers_its_verdict() {
    let d = detached(&["doctor", "--timeout", "250"]);
    match &d.routed {
        Routed::Query(q) => {
            assert_eq!(q.kind, QueryKind::Doctor);
            assert_eq!(q.budget_ms, Some(250));
        }
        other => panic!("expected a doctor query, got {other:?}"),
    }
    assert_eq!(d.exit, Exit::FromSubCommand);
    let over = detached(&["doctor", "--timeout", &(MAX_BUDGET_MS + 1).to_string()]);
    assert_eq!(usage_of(&over).0, Refusal::ValueOutOfRange);
    assert_eq!(over.exit.code(), Some(2));
}

// ── B02-B — the boundary refusals ───────────────────────────────────────────

/// `restart` with no target: usage error 2, and no service is planned.
#[test]
fn b_restart_with_no_target_plans_no_service_change() {
    let d = at_terminal(&["restart"]);
    let (refusal, offending, syntax) = usage_of(&d);
    assert_eq!(refusal, Refusal::MissingServiceTarget);
    assert_eq!(offending, None, "there is no offending word to echo");
    assert!(syntax.contains("restart <telepty|orchestrator>"));
    assert_eq!(d.exit.code(), Some(2));
    assert_eq!(d.runs(), Runs::Nothing);
}

/// `--workspace` on the telepty service is a usage error 2, and no service
/// change is planned. It applies to the orchestrator only.
#[test]
fn b_workspace_on_telepty_is_usage_two() {
    for op in ["start", "restart"] {
        let d = at_terminal(&[op, "telepty", "--workspace", "/tmp/w"]);
        let (refusal, offending, _) = usage_of(&d);
        assert_eq!(refusal, Refusal::WorkspaceNotApplicable);
        assert_eq!(offending.as_deref(), Some("--workspace"));
        assert_eq!(d.exit.code(), Some(2));
        assert_eq!(d.runs(), Runs::Nothing, "{op} planned a service change");
    }
    // The same option on the orchestrator is accepted and passed on verbatim.
    let ok = at_terminal(&["start", "orchestrator", "--workspace", "/tmp/w"]);
    assert_eq!(plan_of(&ok).workspace.as_deref(), Some("/tmp/w"));
}

/// A known component with no such operation is refused, naming only that word.
#[test]
fn b_a_component_without_the_operation_is_refused() {
    let d = at_terminal(&["restart", "brain"]);
    let (refusal, offending, syntax) = usage_of(&d);
    assert_eq!(refusal, Refusal::NoSuchOperation);
    assert_eq!(offending.as_deref(), Some("brain"));
    assert!(syntax.contains("telepty|orchestrator"));
    assert_eq!(d.runs(), Runs::Nothing);
}

/// A component that has no command of its own must be given a sub-word.
#[test]
fn b_a_component_with_no_own_command_needs_a_sub_word() {
    let d = detached(&["deliberation", "nope"]);
    let (refusal, offending, syntax) = usage_of(&d);
    assert_eq!(refusal, Refusal::SubWordRequired);
    assert_eq!(offending.as_deref(), Some("nope"));
    assert!(syntax.contains("doctor|install"));

    let ok = detached(&["deliberation", "doctor", "--", "-v"]);
    let s = sub_of(&ok);
    assert_eq!(s.sub, Some("doctor"));
    assert_eq!(s.args, vec!["--", "-v"]);
}

/// An option that needs a value and does not get one is a usage error naming
/// the option, never the next word.
#[test]
fn b_an_option_without_its_value_is_refused_naming_only_the_option() {
    let d = detached(&["status", "--port"]);
    let (refusal, offending, _) = usage_of(&d);
    assert_eq!(refusal, Refusal::OptionNeedsValue);
    assert_eq!(offending.as_deref(), Some("--port"));
}

// ── B02-X — the unknown word ────────────────────────────────────────────────

/// An unknown module's arguments are never read as the default service start,
/// and the refusal shows the allowed syntax while echoing no more than the one
/// offending word.
#[test]
fn x_an_unknown_module_is_never_read_as_the_default_start() {
    let d = detached(&["frobnicate", "--port", "1", "--yes"]);
    assert_eq!(d.runs(), Runs::Nothing, "an unknown word started a service");
    assert!(!matches!(d.routed, Routed::Service(_)));
    let (refusal, offending, syntax) = usage_of(&d);
    assert_eq!(refusal, Refusal::UnknownCommand);
    assert_eq!(d.exit.code(), Some(2));
    assert_eq!(d.channel, Channel::Stderr);

    assert_eq!(offending.as_deref(), Some("frobnicate"));
    let echoed = offending.unwrap();
    assert!(
        !echoed.contains(' ') && !echoed.contains("--port") && !echoed.contains("--yes"),
        "the refusal echoed more than the offending word: {echoed:?}"
    );

    assert!(!syntax.is_empty(), "a refusal must show the allowed syntax");
    assert_eq!(syntax, allowed_syntax());
    for word in ["status", "doctor", "start", "restart", "help"] {
        assert!(syntax.contains(word), "allowed syntax omits {word}");
    }
}

/// The new `setup` and `gui` words are not aliases of any existing service
/// command: they are unknown, and nothing runs.
#[test]
fn x_setup_and_gui_are_not_aliases_of_a_service_command() {
    for word in ["setup", "gui", "install", "create", "new"] {
        let d = at_terminal(&[word]);
        assert_eq!(usage_of(&d).0, Refusal::UnknownCommand, "{word}");
        assert_eq!(d.runs(), Runs::Nothing, "{word} ran something");
        let with_args = at_terminal(&[word, "telepty"]);
        assert_eq!(
            with_args.runs(),
            Runs::Nothing,
            "{word} telepty ran something"
        );
    }
    // And they are not component words either.
    for word in ["setup", "gui"] {
        let d = at_terminal(&["help", word]);
        assert_eq!(usage_of(&d).0, Refusal::NoSuchHelpTopic);
    }
}

/// A refusal never echoes a value the caller supplied for something else.
#[test]
fn x_a_refusal_never_echoes_a_supplied_value() {
    let secretish = "/home/someone/private-workspace";
    let d = at_terminal(&["restart", "telepty", "--workspace", secretish]);
    let (_, offending, syntax) = usage_of(&d);
    assert_eq!(offending.as_deref(), Some("--workspace"));
    assert!(!syntax.contains(secretish));
}

// ── B02-R — independence and the restart guard ──────────────────────────────

/// Each parse is independent: a help request after a refused, confirmed
/// selection decides exactly as a lone help request does. Nothing carries.
#[test]
fn r_each_parse_is_independent_of_the_one_before() {
    let lone_help = at_terminal(&["help"]);

    let _cancelled = at_terminal(&["restart", "telepty", "--yes"]);
    let _refused = at_terminal(&["frobnicate", "--yes"]);
    let after = at_terminal(&["help"]);

    assert_eq!(
        after, lone_help,
        "a previous selection reached a later parse"
    );
    assert_eq!(after.routed, Routed::Help(HelpTopic::Overview));

    // The confirmation flag of the earlier call did not survive either.
    let next_restart = at_terminal(&["restart", "telepty"]);
    assert_eq!(plan_of(&next_restart).confirmation, Confirmation::Required);
    assert!(!plan_of(&next_restart).actionable());
}

/// A restart is never planned as actionable without an explicitly named target
/// and a stated confirmation — with or without a terminal.
#[test]
fn r_restart_is_never_actionable_without_a_named_confirmed_target() {
    for terminal in [Terminal::Attached, Terminal::Detached] {
        let d = route(&Invocation::new(["restart", "telepty"], terminal));
        let plan = plan_of(&d);
        assert!(plan.target_named);
        assert_eq!(plan.confirmation, Confirmation::Required);
        assert!(
            !plan.actionable(),
            "an unconfirmed restart was handed over for {terminal:?}"
        );

        let confirmed = route(&Invocation::new(["restart", "telepty", "--yes"], terminal));
        let plan = plan_of(&confirmed);
        assert_eq!(plan.confirmation, Confirmation::Granted);
        assert!(plan.actionable());
    }
    // No target, so there is no plan to be actionable at all.
    assert_eq!(
        usage_of(&at_terminal(&["restart", "--yes"])).0,
        Refusal::MissingServiceTarget
    );
}

/// A start needs no confirmation and is actionable at once; the orchestrator
/// asks for its own, so the confirmation flag does not apply to it.
#[test]
fn r_start_needs_no_confirmation_and_yes_is_scoped() {
    let d = detached(&["start", "orchestrator"]);
    let plan = plan_of(&d);
    assert_eq!(plan.confirmation, Confirmation::NotNeeded);
    assert!(plan.actionable());

    let d = at_terminal(&["restart", "orchestrator", "--yes"]);
    assert_eq!(usage_of(&d).0, Refusal::ConfirmationNotApplicable);
    let d = at_terminal(&["start", "telepty", "--yes"]);
    assert_eq!(usage_of(&d).0, Refusal::UnknownOption);
}

// ── order and channel preservation ──────────────────────────────────────────

/// The argument order of an existing stand-alone command is preserved exactly,
/// including repeats, empty words and words that look like options.
#[test]
fn argument_order_of_existing_stand_alone_commands_is_preserved() {
    let given = ["ls", "-la", "", "--port", "9", "--", "-h", "ls", "x y"];
    let mut argv = vec!["telepty"];
    argv.extend(given);
    let d = detached(&argv);
    let s = sub_of(&d);
    assert_eq!(s.component, Component::Telepty);
    assert_eq!(s.sub, None);
    assert_eq!(s.args, given.to_vec());
}

/// Every route states one channel, and a refusal is always stderr while an
/// answer is always stdout.
#[test]
fn every_route_states_exactly_one_channel() {
    let cases: &[(&[&str], Channel)] = &[
        (&[], Channel::Stdout),
        (&["status", "--json"], Channel::Stdout),
        (&["doctor"], Channel::Stdout),
        (&["help"], Channel::Stdout),
        (&["help", "telepty"], Channel::Stdout),
        (&["version"], Channel::Stdout),
        (&["start"], Channel::Stderr),
        (&["restart", "telepty", "--yes"], Channel::Stderr),
        (&["frobnicate"], Channel::Stderr),
        (&["restart"], Channel::Stderr),
        (&["telepty", "status"], Channel::Inherited),
    ];
    for (argv, channel) in cases {
        let d = detached(argv);
        assert_eq!(d.channel, *channel, "{argv:?}");
        if d.is_usage_error() {
            assert_eq!(d.channel, Channel::Stderr, "{argv:?}");
            assert_eq!(d.exit.code(), Some(2), "{argv:?}");
        }
    }
}

/// A leading option with no verb is the status query, as today — and an
/// unknown one is a usage error, not an unknown command.
#[test]
fn a_leading_option_is_the_status_query() {
    let d = detached(&["--json"]);
    assert!(matches!(&d.routed, Routed::Query(q) if q.kind == QueryKind::Status && q.json));
    let d = detached(&["--zzz"]);
    let (refusal, offending, syntax) = usage_of(&d);
    assert_eq!(refusal, Refusal::UnknownOption);
    assert_eq!(offending.as_deref(), Some("--zzz"));
    assert!(syntax.contains("[status]"));
}

/// An extra positional after a complete command is refused, naming only the
/// extra word.
#[test]
fn an_extra_positional_is_refused() {
    let d = detached(&["start", "telepty", "extra"]);
    let (refusal, offending, _) = usage_of(&d);
    assert_eq!(refusal, Refusal::UnexpectedArgument);
    assert_eq!(offending.as_deref(), Some("extra"));
    let d = detached(&["status", "extra"]);
    assert_eq!(usage_of(&d).0, Refusal::UnexpectedArgument);
}

/// Two identical invocations always decide identically, and the terminal never
/// changes which route is chosen.
#[test]
fn the_terminal_never_changes_which_route_is_chosen() {
    let samples: &[&[&str]] = &[
        &[],
        &["status"],
        &["doctor", "--json"],
        &["start"],
        &["restart", "telepty"],
        &["telepty", "--help"],
        &["help", "devkit"],
        &["frobnicate"],
    ];
    for argv in samples {
        let a = at_terminal(argv);
        let b = detached(argv);
        let again = at_terminal(argv);
        assert_eq!(a, again, "{argv:?} decided differently when repeated");
        assert_eq!(
            std::mem::discriminant(&a.routed),
            std::mem::discriminant(&b.routed),
            "{argv:?} took a different route without a terminal"
        );
        assert_eq!(a.exit, b.exit, "{argv:?}");
        assert_eq!(a.channel, b.channel, "{argv:?}");
    }
}

// ── B2b Reds, recorded on unchanged b2 ────────────────────────────────────

/// The echo is one word, but a word can be a path: an attached value rides
/// into the refusal together with the option name.
#[test]
fn b2b_an_attached_value_never_reaches_the_refusal() {
    let secretish = "/Users/x/secret";
    let cases: &[(&[&str], Refusal, &str)] = &[
        // A typo: unknown option, attached value.
        (
            &["status", "--wrkspace=/Users/x/secret"],
            Refusal::UnknownOption,
            "--wrkspace",
        ),
        // A real option where it does not apply, attached value.
        (
            &["version", "--workspace=/Users/x/secret"],
            Refusal::UnknownOption,
            "--workspace",
        ),
        // A flag that takes no value, given one.
        (
            &["status", "--json=/Users/x/secret"],
            Refusal::OptionTakesNoValue,
            "--json",
        ),
    ];
    for (argv, expected, name) in cases {
        let d = detached(argv);
        let (refusal, offending, syntax) = usage_of(&d);
        assert_eq!(refusal, *expected, "{argv:?}");
        let echoed = offending.expect("an option-shaped word is named");
        assert_eq!(echoed, *name, "the echo must be the option name alone");
        assert!(!echoed.contains('='), "nothing from the equals sign on");
        assert!(!echoed.contains('/'), "no path separator from a value");
        assert!(!echoed.contains(secretish));
        assert!(!syntax.contains(secretish));
    }
}

/// A detached value is a value too: `--port /Users/x/secret` names the option,
/// never the word after it.
#[test]
fn b2b_a_detached_value_is_not_echoed_either() {
    let d = detached(&["status", "--port", "/Users/x/secret"]);
    let (refusal, offending, syntax) = usage_of(&d);
    assert_eq!(refusal, Refusal::ValueOutOfRange);
    assert_eq!(offending.as_deref(), Some("--port"));
    assert!(!syntax.contains("secret"));
    let d = detached(&["doctor", "--timeout=/Users/x/secret"]);
    assert_eq!(usage_of(&d).1.as_deref(), Some("--timeout"));
}

/// Short forms are option-shaped too, and carry no value to leak.
#[test]
fn b2b_a_short_form_is_named_without_a_value() {
    let d = detached(&["status", "-y"]);
    let (refusal, offending, _) = usage_of(&d);
    assert_eq!(refusal, Refusal::UnknownOption);
    assert_eq!(offending.as_deref(), Some("-y"));
    // `-y=…` is still option-shaped: the name alone survives.
    let d = detached(&["status", "-y=/Users/x/secret"]);
    assert_eq!(usage_of(&d).1.as_deref(), Some("-y"));
}

/// A word that is not option-shaped keeps its one-word echo, unchanged.
#[test]
fn b2b_a_plain_word_keeps_its_one_word_echo() {
    assert_eq!(
        usage_of(&detached(&["frobnicate"])).1.as_deref(),
        Some("frobnicate")
    );
    assert_eq!(
        usage_of(&detached(&["start", "telepty", "extra"]))
            .1
            .as_deref(),
        Some("extra")
    );
    assert_eq!(
        usage_of(&detached(&["restart", "brain"])).1.as_deref(),
        Some("brain")
    );
    // An equals sign inside a plain word is not a value marker: it is part of
    // the one word the caller typed as a command.
    assert_eq!(usage_of(&detached(&["a=b"])).1.as_deref(), Some("a=b"));
}

/// The echo is length-bound at `MAX_ECHO_BYTES` (64), cut on a character
/// boundary, for both option-shaped and plain words.
#[test]
fn b2b_the_echo_is_length_bound() {
    assert_eq!(MAX_ECHO_BYTES, 64);
    let long = "x".repeat(500);
    let echoed = usage_of(&detached(&[&long])).1.expect("named");
    assert_eq!(echoed.len(), MAX_ECHO_BYTES);
    assert!(long.starts_with(&echoed));

    let long_option = format!("--{}", "x".repeat(500));
    let echoed = usage_of(&detached(&["status", &long_option]))
        .1
        .expect("named");
    assert_eq!(echoed.len(), MAX_ECHO_BYTES);

    // A multi-byte word is cut at a boundary, never through a character.
    let wide = "é".repeat(100);
    let echoed = usage_of(&detached(&[&wide])).1.expect("named");
    assert!(echoed.len() <= MAX_ECHO_BYTES);
    assert!(wide.starts_with(&echoed));
    assert_eq!(echoed.chars().count(), MAX_ECHO_BYTES / 2);
}

/// One table over every `Refusal` variant: with a path-shaped marker placed
/// only in value positions, no character after an equals sign and no path
/// separator from a value ever reaches `offending` or `syntax`.
#[test]
fn b2b_no_refusal_variant_leaks_a_value() {
    const MARK: &str = "/Users/x/secret";
    // Every variant, with the marker in a value position wherever one exists.
    let table: &[(&[&str], Refusal)] = &[
        (&["frobnicate"], Refusal::UnknownCommand),
        (
            &["status", "--wrkspace=/Users/x/secret"],
            Refusal::UnknownOption,
        ),
        (&["status", "--port"], Refusal::OptionNeedsValue),
        (
            &["status", "--json=/Users/x/secret"],
            Refusal::OptionTakesNoValue,
        ),
        (&["start", "telepty", "extra"], Refusal::UnexpectedArgument),
        (&["restart"], Refusal::MissingServiceTarget),
        (&["restart", "brain"], Refusal::NoSuchOperation),
        (
            &["restart", "telepty", "--workspace=/Users/x/secret"],
            Refusal::WorkspaceNotApplicable,
        ),
        (
            &["restart", "orchestrator", "--yes"],
            Refusal::ConfirmationNotApplicable,
        ),
        (&["help", "nosuch"], Refusal::NoSuchHelpTopic),
        (
            &["doctor", "--timeout=/Users/x/secret"],
            Refusal::ValueOutOfRange,
        ),
        (&["deliberation", "nope"], Refusal::SubWordRequired),
    ];
    let mut seen = std::collections::BTreeSet::new();
    for (argv, expected) in table {
        let d = detached(argv);
        let (refusal, offending, syntax) = usage_of(&d);
        assert_eq!(refusal, *expected, "{argv:?}");
        seen.insert(format!("{refusal:?}"));

        if let Some(echoed) = &offending {
            assert!(
                !echoed.contains('='),
                "{argv:?} echoed past an equals sign: {echoed:?}"
            );
            assert!(
                !echoed.contains(MARK) && !echoed.contains("secret"),
                "{argv:?} echoed a value: {echoed:?}"
            );
            assert!(echoed.len() <= MAX_ECHO_BYTES, "{argv:?}");
            // A path separator can only have come from a value position: no
            // word in this router's own vocabulary contains one.
            assert!(
                !echoed.contains('/'),
                "{argv:?} echoed a path separator: {echoed:?}"
            );
        }
        assert!(!syntax.contains(MARK), "{argv:?} leaked into the syntax");
        assert!(!syntax.contains("secret"), "{argv:?}");
        assert!(!syntax.is_empty(), "{argv:?}");
        assert_eq!(d.exit.code(), Some(2), "{argv:?}");
        assert_eq!(d.channel, Channel::Stderr, "{argv:?}");
        assert_eq!(d.runs(), Runs::Nothing, "{argv:?}");
    }
    assert_eq!(
        seen.len(),
        table.len(),
        "every variant appears exactly once"
    );
}

// ── B2c · the names that cross the wire ───────────────────────────────────

/// Every variant that crosses the wire, listed with the name the kernel gives
/// it. The route renders both fields from `Debug`, so these strings are the
/// op's output: each row asserts the kernel's name *and* that it is byte-for-
/// byte what the route produces today, so nothing changes on the wire.
///
/// A variant added without a name fails to compile — `name()` has no default
/// arm — and one added without a row fails the coverage assertions below.
#[test]
fn b2c_every_wire_name_is_stable_and_unchanged() {
    let runs: [(Runs, &str); 10] = [
        (Runs::Nothing, "nothing"),
        (Runs::Component(Component::Aterm), "component(aterm)"),
        (Runs::Component(Component::Telepty), "component(telepty)"),
        (Runs::Component(Component::Devkit), "component(devkit)"),
        (Runs::Component(Component::Brain), "component(brain)"),
        (
            Runs::Component(Component::Deliberation),
            "component(deliberation)",
        ),
        (
            Runs::Component(Component::Orchestrator),
            "component(orchestrator)",
        ),
        (Runs::Component(Component::Logger), "component(logger)"),
        (Runs::Service(Service::Telepty), "service(telepty)"),
        (
            Runs::Service(Service::Orchestrator),
            "service(orchestrator)",
        ),
    ];
    for (value, name) in runs {
        assert_eq!(value.name(), name, "the kernel's name for {value:?}");
        // The route renders `format!("{:?}", runs).to_lowercase()`.
        assert_eq!(
            format!("{value:?}").to_lowercase(),
            name,
            "the name must be exactly what the wire carries today"
        );
    }

    let refusals: [(Refusal, &str); 12] = [
        (Refusal::UnknownCommand, "UnknownCommand"),
        (Refusal::UnknownOption, "UnknownOption"),
        (Refusal::OptionNeedsValue, "OptionNeedsValue"),
        (Refusal::OptionTakesNoValue, "OptionTakesNoValue"),
        (Refusal::UnexpectedArgument, "UnexpectedArgument"),
        (Refusal::MissingServiceTarget, "MissingServiceTarget"),
        (Refusal::NoSuchOperation, "NoSuchOperation"),
        (Refusal::WorkspaceNotApplicable, "WorkspaceNotApplicable"),
        (
            Refusal::ConfirmationNotApplicable,
            "ConfirmationNotApplicable",
        ),
        (Refusal::NoSuchHelpTopic, "NoSuchHelpTopic"),
        (Refusal::ValueOutOfRange, "ValueOutOfRange"),
        (Refusal::SubWordRequired, "SubWordRequired"),
    ];
    for (value, name) in refusals {
        assert_eq!(value.name(), name, "the kernel's name for {value:?}");
        // The route renders `format!("{:?}", usage.refusal)` — not lowered.
        assert_eq!(format!("{value:?}"), name);
    }

    // Coverage: every value the kernel knows about has a row here, and no two
    // rows share a name.
    for value in Runs::ALL {
        assert!(
            runs.iter().any(|(listed, _)| *listed == value),
            "{value:?} crosses the wire with no row in this table"
        );
    }
    for value in Refusal::ALL {
        assert!(
            refusals.iter().any(|(listed, _)| *listed == value),
            "{value:?} crosses the wire with no row in this table"
        );
    }
    let mut names: Vec<&str> = runs
        .iter()
        .map(|(_, n)| *n)
        .chain(refusals.iter().map(|(_, n)| *n))
        .collect();
    names.sort_unstable();
    let count = names.len();
    names.dedup();
    assert_eq!(names.len(), count, "two variants share one wire name");
}
