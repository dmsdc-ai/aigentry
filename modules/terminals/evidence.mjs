/**
 * Passive evidence about the terminal host this process runs in.
 *
 *   import { collectEvidence } from './evidence.mjs';
 *   const evidence = collectEvidence();                  // real process
 *   const fake = collectEvidence({ env, stdout, cwd });  // injected, for tests
 *
 * Passive by construction. This module reads a fixed allow-list of environment
 * variables, the TTY flags of the current streams, the platform and the working
 * directory. It never spawns a process, never opens a socket, never reads a file
 * and never touches a daemon, so collecting evidence can neither start a terminal
 * session nor leak anything beyond the names listed in ENV_KEYS. `node:child_process`
 * is deliberately absent from the whole modules/terminals tree, and
 * tests/terminal-runtime.test.mjs asserts that by reading the sources.
 *
 * Why an allow-list: the environment of an agent session routinely carries proxy
 * credentials and tokens. A detector that iterated over `process.env` would copy
 * those into state responses and logs. Only the keys below are ever read, and the
 * returned record carries a redacted *presence* map (`markers`) plus the few values
 * that are identifiers by definition (workspace, task, sid, attempt, session names).
 *
 * What this module does NOT establish: that a detected host is the visible
 * foreground terminal of a real user, or that the orchestrator authorized anything.
 * Those are decided in sessions.mjs against an explicitly bound adapter; evidence
 * only reports what the environment states about itself.
 */

/**
 * Environment keys this module may read, grouped by what they witness.
 *
 * Provenance of each group is recorded in hosts.mjs. Keys whose host markers could
 * not be confirmed from documentation or from this machine are marked `unconfirmed`
 * there, and an unconfirmed marker can never by itself make a host "confirmed".
 */
export const ENV_KEYS = Object.freeze([
  // Generic terminal identity.
  'TERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'TERM_SESSION_ID', 'TERMINAL_EMULATOR',
  'COLORTERM', 'LANG', 'NO_COLOR',
  // Multiplexers.
  'TMUX', 'TMUX_PANE', 'STY', 'WINDOW', 'ZELLIJ', 'ZELLIJ_SESSION_NAME', 'ZELLIJ_PANE_ID',
  // Emulators.
  'ITERM_SESSION_ID', 'ITERM_PROFILE', 'WT_SESSION', 'WT_PROFILE_ID', 'KITTY_WINDOW_ID',
  'ALACRITTY_WINDOW_ID', 'WEZTERM_PANE', 'WEZTERM_UNIX_SOCKET', 'GHOSTTY_RESOURCES_DIR',
  'KONSOLE_VERSION', 'VTE_VERSION', 'VSCODE_INJECTION', 'VSCODE_GIT_IPC_HANDLE',
  // Project hosts (markers unconfirmed, see hosts.mjs).
  'PASEO_SESSION', 'PASEO_SESSION_ID', 'PASEO_WORKSPACE', 'PASEO_PANE',
  'CMUX_SESSION', 'CMUX_SESSION_ID', 'CMUX_WORKSPACE', 'CMUX_PANE', 'ORCA_HERDR',
  'ATERM_SESSION', 'ATERM_SESSION_ID', 'ATERM_WORKSPACE',
  // the allow-list: read by hosts.mjs for the unconfirmed paseo family hint. They were
  // read straight from `process.env`, outside this list and outside `read()`,
  // so the allow-list the module documents was not actually enforced there.
  'PASEO_WORKSPACE_ID', 'PASEO_TERMINAL_ID',
  // Agent placement: workspace / task / sid / attempt / attendedness.
  'AIGENTRY_TARGET_CWD', 'AIGENTRY_WORKSPACE', 'AIGENTRY_TASK_ID', 'AIGENTRY_TASK',
  'AIGENTRY_WORKER_SESSION_ID', 'AIGENTRY_SID', 'AIGENTRY_WORKER_ATTEMPT',
  'AIGENTRY_SESSION_ATTENDED', 'CLAUDE_CODE_SESSION_ATTENDED', 'SANDBOX_RUNTIME',
]);

const KEY_SET = new Set(ENV_KEYS);

/** A non-empty, control-character-free, length-capped identifier read from the host. */
const MAX_VALUE_CHARS = 256;
export function identifier(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_VALUE_CHARS) return null;
  // Control characters in an identifier would corrupt any log or JSON consumer that
  // echoes it; such a value is dropped rather than sanitized into something else.
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Read one allow-listed variable. Reading anything else is a programming error.
 *
 * Exported for `hosts.mjs` (the allow-list), which has the only other environment read
 * in this tree: the guard is worth nothing if a sibling module can step around
 * it, and the alternative — a second copy of the check there — is the
 * two-places-one-rule problem.
 */
export function read(env, key) {
  if (!KEY_SET.has(key)) throw new Error(`Environment key ${key} is not in the terminal evidence allow-list`);
  return identifier(env?.[key]);
}

const first = (env, keys) => {
  for (const key of keys) {
    const value = read(env, key);
    if (value !== null) return value;
  }
  return null;
};

/**
 * Is a visible, attended foreground terminal actually witnessed?
 *
 * Two independent facts are required and both are observed, never assumed:
 *   - a TTY on the process streams, i.e. the process is attached to a terminal;
 *   - an explicit attended marker set by the launcher (`1`).
 * A missing marker is treated as "not attended", never as "probably attended":
 * an unattended or headless run is exactly the case this gate exists to refuse.
 */
function foregroundOf(env, stdout, stdin) {
  const tty = Boolean(stdout?.isTTY) && Boolean(stdin?.isTTY);
  const marker = first(env, ['AIGENTRY_SESSION_ATTENDED', 'CLAUDE_CODE_SESSION_ATTENDED']);
  const attended = marker === '1';
  const term = read(env, 'TERM');
  const dumb = term === null || term === 'dumb';
  const detail = !tty ? 'no tty on stdin/stdout'
    : !attended ? (marker === null ? 'no attended marker in the environment' : `attended marker is ${marker}`)
      : dumb ? `TERM is ${term ?? 'unset'}` : null;
  return Object.freeze({ visible: tty && attended && !dumb, tty, attended, attendedMarker: marker, dumb, detail });
}

/**
 * A frozen snapshot of what the environment says about its terminal and placement.
 *
 * All fields are either booleans, small enums, or identifiers that the host itself
 * publishes as identifiers. `markers` is presence-only: the *names* of allow-listed
 * variables that are set, never their values, so it is safe to log and to return.
 */
export function collectEvidence({
  env = process.env,
  stdout = process.stdout,
  stdin = process.stdin,
  platform = process.platform,
  cwd = process.cwd(),
} = {}) {
  const markers = ENV_KEYS.filter(key => read(env, key) !== null);
  return Object.freeze({
    platform: identifier(platform) ?? 'unknown',
    cwd: identifier(cwd),
    term: read(env, 'TERM'),
    termProgram: read(env, 'TERM_PROGRAM'),
    termProgramVersion: read(env, 'TERM_PROGRAM_VERSION'),
    terminalEmulator: read(env, 'TERMINAL_EMULATOR'),
    sandboxed: read(env, 'SANDBOX_RUNTIME') === '1',
    foreground: foregroundOf(env, stdout, stdin),
    placement: Object.freeze({
      workspace: first(env, ['AIGENTRY_WORKSPACE', 'AIGENTRY_TARGET_CWD']) ?? identifier(cwd),
      task: first(env, ['AIGENTRY_TASK_ID', 'AIGENTRY_TASK']),
      sid: first(env, ['AIGENTRY_WORKER_SESSION_ID', 'AIGENTRY_SID']),
      attempt: read(env, 'AIGENTRY_WORKER_ATTEMPT'),
    }),
    /** Values of host-published session/workspace identifiers, for host matching. */
    values: Object.freeze(Object.fromEntries(markers.map(key => [key, read(env, key)]))),
    markers: Object.freeze(markers),
  });
}
