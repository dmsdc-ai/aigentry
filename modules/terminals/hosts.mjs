/**
 * Host adapters: which terminal host this process runs in, and what
 * that host is actually evidenced to be able to do.
 *
 *   import { detectHost, hostRecords, HOSTS } from './hosts.mjs';
 *   const host = detectHost(collectEvidence());   // { id, name, state, capabilities, ... }
 *
 * ── Feasibility record (HARD RULE, AGENTS.md "기능 구현 전 실현 가능성 조사") ──────
 * Investigated 2026-12-15 inside this very worker sandbox, offline, read-only.
 *
 * 1. Environment-variable host identification is the mechanism every terminal
 *    documents for this purpose, and it needs no privilege beyond reading the
 *    process environment. Confirmed 🟢 for the generic hosts below.
 * 2. Observed on this machine (`env` name dump, see the task report): TERM=dumb,
 *    no TERM_PROGRAM, no TMUX or STY, no PASEO, CMUX or ATERM variable, stdin and
 *    stdout are not TTYs, CLAUDE_CODE_SESSION_ATTENDED=0, SANDBOX_RUNTIME=1.
 *    So on this host the honest result is "no terminal host confirmed", and every
 *    session action is refused — that outcome is the detector working, not failing.
 * 3. `paseo` and `cmux` executables do exist on PATH here (/opt/homebrew/bin).
 *    That witnesses installation only; it is not evidence of running *inside*
 *    either one, so it is never used for detection. Probing them by execution is
 *    outside this task's authority ("no daemon commands now", "no arbitrary
 *    commands"), so it was not attempted.
 * 4. Paseo, Orca Herdr T3 cmux and aterm publish no environment-marker contract
 *    that could be verified from the evidence available to this worker. Their
 *    descriptors below are therefore `confidence: 'unconfirmed'`: matching one
 *    yields state 'unverified', never 'confirmed', and never a session capability.
 *    Judgment for those three: 🟠 verification required — resolved honestly by
 *    requiring an explicitly bound adapter (sessions.mjs) instead of guessing.
 * 5. Privacy/security review: only the allow-listed names in evidence.mjs are read
 *    and only {id, name, state, capabilities} leaves this module, so no environment
 *    value — proxy credential, token or path — can reach a response or a log.
 *
 * ── Capability strings ────────────────────────────────────────────────────────
 * Each capability is a claim about the *current* process, and each one is derived
 * from a predicate over observed evidence (see CAPABILITIES). Nothing is asserted
 * from a host's reputation: a host that is famous for panes does not get 'panes'
 * unless its pane variable is actually set. 'agent-sessions' is never granted here
 * at all — only a verified bound adapter can add it, in sessions.mjs.
 */
import { collectEvidence, identifier, read } from './evidence.mjs';

/** State of a host record. `confirmed` is the only state that can carry actions. */
export const HOST_STATES = Object.freeze(['confirmed', 'unverified', 'absent']);

const has = (evidence, key) => evidence.markers.includes(key);
const value = (evidence, key) => evidence.values[key] ?? null;
const termIs = (evidence, pattern) => typeof evidence.term === 'string' && pattern.test(evidence.term);
const program = (evidence, name) => evidence.termProgram === name;

/**
 * Host descriptors, most specific first: a multiplexer inside an emulator is the
 * host that actually owns the pane, so TMUX/STY/ZELLIJ are matched before the
 * emulator that drew the window.
 *
 * `confidence`:
 *   'documented'   — the marker is the host's own published identification variable.
 *   'unconfirmed'  — plausible marker for a host whose contract this worker could
 *                    not verify; a match is reported but never treated as confirmed.
 */
export const HOSTS = Object.freeze([
  {
    id: 'paseo',
    name: 'Paseo',
    confidence: 'unconfirmed',
    match: e => has(e, 'PASEO_SESSION') || has(e, 'PASEO_SESSION_ID') || has(e, 'PASEO_WORKSPACE'),
    session: e => value(e, 'PASEO_SESSION_ID') ?? value(e, 'PASEO_SESSION'),
    workspace: e => value(e, 'PASEO_WORKSPACE'),
    pane: e => value(e, 'PASEO_PANE'),
  },
  {
    id: 'cmux',
    name: 'Orca Herdr T3 cmux',
    confidence: 'unconfirmed',
    match: e => has(e, 'CMUX_SESSION') || has(e, 'CMUX_SESSION_ID') || has(e, 'CMUX_WORKSPACE'),
    session: e => value(e, 'CMUX_SESSION_ID') ?? value(e, 'CMUX_SESSION'),
    workspace: e => value(e, 'CMUX_WORKSPACE'),
    pane: e => value(e, 'CMUX_PANE'),
  },
  {
    id: 'aterm',
    name: 'aterm',
    confidence: 'unconfirmed',
    match: e => has(e, 'ATERM_SESSION') || has(e, 'ATERM_SESSION_ID'),
    session: e => value(e, 'ATERM_SESSION_ID') ?? value(e, 'ATERM_SESSION'),
    workspace: e => value(e, 'ATERM_WORKSPACE'),
  },
  {
    id: 'tmux',
    name: 'tmux',
    confidence: 'documented',
    match: e => has(e, 'TMUX'),
    // $TMUX is "socket,pid,session"; only the session index is an identifier worth
    // reporting, and the socket path is deliberately left out of the record.
    session: e => identifier((value(e, 'TMUX') ?? '').split(',')[2] ?? ''),
    pane: e => value(e, 'TMUX_PANE'),
    multiplexer: true,
  },
  {
    id: 'zellij',
    name: 'Zellij',
    confidence: 'documented',
    match: e => has(e, 'ZELLIJ'),
    session: e => value(e, 'ZELLIJ_SESSION_NAME'),
    pane: e => value(e, 'ZELLIJ_PANE_ID'),
    multiplexer: true,
  },
  {
    id: 'screen',
    name: 'GNU screen',
    confidence: 'documented',
    match: e => has(e, 'STY'),
    session: e => value(e, 'STY'),
    pane: e => value(e, 'WINDOW'),
    multiplexer: true,
  },
  {
    id: 'vscode',
    name: 'VS Code integrated terminal',
    confidence: 'documented',
    match: e => program(e, 'vscode') || has(e, 'VSCODE_INJECTION'),
  },
  {
    id: 'iterm2',
    name: 'iTerm2',
    confidence: 'documented',
    match: e => program(e, 'iTerm.app') || has(e, 'ITERM_SESSION_ID'),
    session: e => value(e, 'ITERM_SESSION_ID'),
  },
  {
    id: 'apple-terminal',
    name: 'Apple Terminal',
    confidence: 'documented',
    match: e => program(e, 'Apple_Terminal'),
    session: e => value(e, 'TERM_SESSION_ID'),
  },
  {
    id: 'wezterm',
    name: 'WezTerm',
    confidence: 'documented',
    match: e => program(e, 'WezTerm') || has(e, 'WEZTERM_PANE'),
    pane: e => value(e, 'WEZTERM_PANE'),
  },
  {
    id: 'kitty',
    name: 'kitty',
    confidence: 'documented',
    match: e => has(e, 'KITTY_WINDOW_ID') || termIs(e, /^xterm-kitty$/),
    pane: e => value(e, 'KITTY_WINDOW_ID'),
  },
  {
    id: 'ghostty',
    name: 'Ghostty',
    confidence: 'documented',
    match: e => program(e, 'ghostty') || has(e, 'GHOSTTY_RESOURCES_DIR'),
  },
  {
    id: 'alacritty',
    name: 'Alacritty',
    confidence: 'documented',
    match: e => has(e, 'ALACRITTY_WINDOW_ID') || termIs(e, /^alacritty$/),
    pane: e => value(e, 'ALACRITTY_WINDOW_ID'),
  },
  {
    id: 'windows-terminal',
    name: 'Windows Terminal',
    confidence: 'documented',
    match: e => has(e, 'WT_SESSION'),
    session: e => value(e, 'WT_SESSION'),
  },
  {
    id: 'jetbrains',
    name: 'JetBrains JediTerm',
    confidence: 'documented',
    match: e => e.terminalEmulator === 'JetBrains-JediTerm',
  },
  {
    id: 'konsole',
    name: 'Konsole',
    confidence: 'documented',
    match: e => has(e, 'KONSOLE_VERSION'),
  },
]);

/**
 * Capability predicates. A capability string appears on a host record only when its
 * predicate holds for the evidence actually collected.
 */
const CAPABILITIES = Object.freeze([
  // The process is attached to a terminal the user can see and is attending.
  ['foreground-tty', (e) => e.foreground.visible],
  // The process is attached to a terminal, attended or not.
  ['tty', (e) => e.foreground.tty],
  // The host multiplexes several sessions in one connection, by definition of the host.
  ['multiplexer', (e, host) => host.multiplexer === true],
  // The host published a stable identifier for this session.
  ['session-id', (e, host) => host.session?.(e) != null],
  // The host published an identifier for this pane/window.
  ['pane-id', (e, host) => host.pane?.(e) != null],
  // The host published its own workspace identity (not merely a working directory).
  ['workspace-id', (e, host) => host.workspace?.(e) != null],
  // The launcher states the placement this worker is bound to.
  ['placement', (e) => e.placement.task !== null && e.placement.sid !== null && e.placement.attempt !== null],
]);

function capabilitiesOf(evidence, host) {
  return Object.freeze(CAPABILITIES.filter(([, predicate]) => predicate(evidence, host)).map(([name]) => name));
}

/**
 * The host this process runs in, decided from evidence alone.
 *
 * Returns a record in the shared `hosts[]` shape plus the fields the session gate
 * needs. When no descriptor matches, the record is the explicit `{ id: 'unknown',
 * state: 'absent' }` host rather than a guess or a null, so every caller has one
 * well-formed thing to refuse against.
 */
export function detectHost(evidence) {
  const matched = HOSTS.find(host => host.match(evidence));
  if (!matched) {
    return Object.freeze({
      id: 'unknown',
      name: 'Unknown terminal host',
      state: 'absent',
      capabilities: capabilitiesOf(evidence, {}),
      confidence: 'none',
      session: null,
      pane: null,
      workspace: evidence.placement.workspace,
      detail: `no host marker among ${evidence.markers.length} allow-listed variables`,
    });
  }
  // 'confirmed' requires a documented marker AND a visible foreground terminal: a
  // documented marker inherited by a background or headless child proves which
  // program wrote the variable, not that a user is looking at it.
  const confirmed = matched.confidence === 'documented' && evidence.foreground.visible;
  return Object.freeze({
    id: matched.id,
    name: matched.name,
    state: confirmed ? 'confirmed' : 'unverified',
    capabilities: capabilitiesOf(evidence, matched),
    confidence: matched.confidence,
    session: matched.session?.(evidence) ?? null,
    pane: matched.pane?.(evidence) ?? null,
    workspace: matched.workspace?.(evidence) ?? evidence.placement.workspace,
    detail: confirmed ? null
      : matched.confidence !== 'documented'
        ? `host marker for ${matched.id} is not a verified contract`
        : (evidence.foreground.detail ?? 'foreground terminal not confirmed'),
  });
}

/** Public observation of this process only. No placement or session authority. */
export function terminalObservation(origin) {
  if (origin !== 'cli' && origin !== 'server') throw new TypeError('Invalid terminal origin');
  const evidence = collectEvidence();
  const host = detectHost(evidence);
  // These markers suggest a family only. Never use them for placement or binding.
  const safeMarker = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,256}$/.test(value);
  // the allow-list: through `read()`, which refuses any key outside ENV_KEYS, so this
  // site is held to the same rule as every other environment read in the tree.
  // `safeMarker` stays on top of it: `read()` decides *whether this key may be
  // read at all*, the charset decides whether the value is a usable marker.
  const paseoHint = host.id === 'unknown'
    && safeMarker(read(process.env, 'PASEO_WORKSPACE_ID'))
    && safeMarker(read(process.env, 'PASEO_TERMINAL_ID'));
  return Object.freeze({
    family: paseoHint ? 'paseo' : host.id,
    confidence: paseoHint ? 'unconfirmed' : (host.id === 'unknown' ? 'absent' : host.confidence),
    origin,
    foreground: evidence.foreground.visible,
  });
}

/** Exactly the four contract fields of `hosts[]`; internal fields never ship. */
export const hostRecord = host => Object.freeze({
  id: host.id,
  name: host.name,
  state: host.state,
  capabilities: [...host.capabilities],
});

/**
 * The `hosts[]` projection: the detected host, plus the host of a bound adapter
 * when that is a different one. An absent host is reported as absent rather than
 * omitted, because "we looked and found nothing" is the useful answer for a UI.
 */
export function hostRecords(host, extra = []) {
  const records = [hostRecord(host)];
  for (const other of extra) {
    if (!records.some(record => record.id === other.id)) records.push(hostRecord(other));
  }
  return Object.freeze(records);
}
