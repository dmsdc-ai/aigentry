// adapter/mcp-stdio.mjs — the aigentry MCP stdio entry.
//
//     node runtime/adapter/mcp-stdio.mjs        # stdin/stdout JSON-RPC, nothing else
//
// It speaks exactly `initialize`, `notifications/initialized`, `tools/list`,
// `tools/call` and `notifications/cancelled`. stdout carries JSON-RPC lines and
// nothing else; every diagnostic goes to stderr, masked.
//
// It is an adapter BESIDE cli.mjs, not an op: it may not share a
// request shape with the internal JSON Lines transport, so this file imports no
// engine client and reaches `route()` never. It also imports no network module:
// no port, no socket, no credential, no daemon. With no transport configured a
// telepty tool call that passes validation answers `blocked`, which MCP.md
// records as an allowed difference.
//
// PROVISIONAL NAMES live only in NAMES below — the bin name, the server name and
// the additive tool prefix are the user's decision before any release.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

/** The single place every provisional public name lives. */
export const NAMES = Object.freeze({
  bin: "aigentry-mcp",            // provisional: registered nowhere
  serverName: "aigentry-mcp",     // provisional: `serverInfo.name`
  serverVersion: "0.0.0-provisional",
  toolPrefix: "aigentry_",        // provisional: additive tool prefix
  /** accepted on tools/call, not listed: the pre-prefix name the spec cites. */
  aliases: Object.freeze({ brain_get_session_context: "aigentry_get_session_context" }),
});

export const PROTOCOL_VERSION = "2024-11-05";

/**
 * Mask a diagnostic before it reaches stderr.
 *
 * What this is, named precisely: **shape-based** redaction —
 * absolute-looking paths and long opaque tokens — plus a listed exception set of
 * environment values redacted by exact match. It is NOT a guarantee that any
 * secret in any variable is masked: a short secret in an unlisted variable would
 * pass. The unit's protection against that is not the mask but the rule that a
 * diagnostic is composed here from named variables only: the forced diagnostic
 * reads `AIGENTRY_MCP_FAKE_SECRET`, and nothing in this file iterates `env`.
 * A caller cannot make the server print a variable of its choosing.
 */
export function mask(text, env = process.env) {
  let out = String(text);
  /** The exception set: exact values redacted regardless of shape. */
  for (const key of ["HOME", "TMPDIR", "AIGENTRY_MCP_PROJECT_ROOT", "AIGENTRY_MCP_PROJECT_ROOTS",
    "AIGENTRY_MCP_FAKE_SECRET", "AIGENTRY_MCP_JOURNAL"]) {
    const v = env[key];
    if (v) out = out.split(v).join("[redacted]");
  }
  // any remaining absolute path, and any long opaque token
  out = out.replace(/(?:[\\/][A-Za-z0-9._-]+){2,}/g, "[redacted]");
  out = out.replace(/\b[A-Za-z0-9]{8,}-[A-Za-z0-9-]{4,}\b/g, "[redacted]");
  return out;
}

export function diagnostic(text, env = process.env, err = process.stderr) {
  err.write(`[aigentry-mcp] ${mask(text, env)}\n`);
}

const str = (extra = {}) => ({ type: "string", ...extra });

/**
 * The telepty 0.11.4 four, byte-for-byte as runtime/compat/stdio/
 * mcp-stdio.test.mjs:54-83 records them. Changing a name or a schema here is a
 * compatibility break, not a refactor.
 */
export const TELEPTY_TOOLS = Object.freeze([
  {
    name: "telepty_list_sessions",
    description: "List telepty sessions.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "telepty_session_status",
    description: "Status of one telepty session.",
    inputSchema: {
      type: "object",
      properties: { session_id: str() },
      required: ["session_id"],
      additionalProperties: false,
    },
  },
  {
    name: "telepty_diagnose_session",
    description: "Diagnose a telepty session.",
    inputSchema: {
      type: "object",
      properties: {
        target: str({ maxLength: 513 }),
        machine_id: str({ maxLength: 256 }),
        session_epoch: str(),
        inject_id: str({ format: "uuid" }),
        tcp_probe: { type: "boolean" },
        process_state: { type: "boolean" },
      },
      required: ["target", "machine_id"],
      additionalProperties: false,
    },
  },
  {
    name: "telepty_inject_session",
    description: "Inject text into a telepty session.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: str(),
        text: str(),
        from: str(),
        no_enter: { type: "boolean", default: false },
      },
      required: ["session_id", "text"],
      additionalProperties: false,
    },
  },
]);

/** Additive, aigentry-only, read-only. Listed in MCP.md as an allowed difference. */
export const AIGENTRY_TOOLS = Object.freeze([
  {
    name: `${NAMES.toolPrefix}get_session_context`,
    description: "Read-only: the recorded context of one session in a project root.",
    inputSchema: {
      type: "object",
      properties: { session_id: str(), project: str() },
      required: ["session_id"],
      additionalProperties: false,
    },
  },
]);

export const TOOLS = Object.freeze([...TELEPTY_TOOLS, ...AIGENTRY_TOOLS]);

/** Tools that may write. Everything else is read-only (case 4 and case 11). */
export const WRITE_TOOLS = Object.freeze(["telepty_inject_session"]);

/**
 * Argument check in telepty's reported shape: a *tool result* carrying the
 * -32602 text, never the JSON-RPC error layer (mcp-stdio.test.mjs:85-96).
 * Returns null when the arguments are acceptable.
 */
export function validate(tool, args) {
  const schema = tool.inputSchema;
  const given = args && typeof args === "object" ? args : {};
  const issues = [];
  for (const key of schema.required ?? []) {
    if (given[key] === undefined) {
      issues.push({ code: "invalid_type", expected: "string", received: "undefined", path: [key],
        message: "Required" });
    }
  }
  // Declared types: every tool's arguments
  // were checked for presence and unknown keys only, so a number where a string
  // belongs reached the tool body and threw there. A type is an argument
  // failure, reported like any other.
  for (const [key, declared] of Object.entries(schema.properties)) {
    const value = given[key];
    if (value === undefined) continue;
    const want = declared.type;
    const got = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
    if (want && got !== want) {
      issues.push({ code: "invalid_type", expected: want, received: got, path: [key],
        message: "Expected " + want + ", received " + got });
    }
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(given)) {
      if (!(key in schema.properties)) {
        issues.push({ code: "unrecognized_keys", keys: [key], path: [], message: "Unrecognized key(s)" });
      }
    }
  }
  if (issues.length === 0) return null;
  return `MCP error -32602: Invalid arguments for tool ${tool.name}: ${JSON.stringify(issues, null, 2)}`;
}

const textResult = (text, isError = false) => ({ content: [{ type: "text", text }], isError });

/** Where case 11's receipt journal lives; absent env = writes record nothing. */
function journalPath(env) { return env.AIGENTRY_MCP_JOURNAL || null; }

function appendJournal(env, record) {
  const p = journalPath(env);
  if (!p) return;
  fs.appendFileSync(p, JSON.stringify(record) + "\n");
}

/** Stable key for a write attempt: the tool and its arguments, nothing else. */
export function writeKey(name, args) {
  const canon = JSON.stringify([name, Object.keys(args ?? {}).sort().map((k) => [k, args[k]])]);
  return createHash("sha256").update(canon).digest("hex").slice(0, 32);
}

export function readJournal(p) {
  if (!p || !fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/**
 * One path segment, and nothing that can leave one. No
 * separator, no `..`, no empty string, no NUL, bounded length.
 */
export const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * The two names the pattern above does match and must not.
 * `..` reads `<root>/context.json` and `.` reads `<root>/sessions/context.json`:
 * both stay inside the configured root, so nothing escaped — but neither is a
 * session id, and a name is refused as a name, not left to a containment test.
 */
export const RESERVED_SESSION_IDS = Object.freeze([".", ".."]);

/** Is `id` a usable session id at all? */
export function validSessionId(id) {
  return typeof id === "string" && SESSION_ID.test(id) && !RESERVED_SESSION_IDS.includes(id);
}

/**
 * Does `<root>/sessions/<id>/context.json` stay under `root`, judged on the
 * joined path alone? Exported so a case can reach it with an id the pattern
 * accepts: containment must not rest on the pattern alone.
 */
export function containsSession(root, id) {
  if (typeof id !== "string" || id === "" || RESERVED_SESSION_IDS.includes(id)) return false;
  const base = path.join(root, "sessions");
  const file = path.resolve(base, id, "context.json");
  return file === path.join(base, id, "context.json") && file.startsWith(base + path.sep);
}

/**
 * Which project roots this tool may read **at all**.
 *
 * Only roots the operator configured in the process environment:
 * `AIGENTRY_MCP_PROJECT_ROOTS` (separated as `PATH` is: `:`, or `;` on Windows) or the single
 * `AIGENTRY_MCP_PROJECT_ROOT`. Each must be an absolute path and is resolved
 * once here. A caller cannot add one: with none configured the tool answers
 * `found: false` and reads nothing. The MCP client is not an authority on which
 * directories are readable.
 */
export function configuredRoots(env) {
  const raw = env.AIGENTRY_MCP_PROJECT_ROOTS ?? env.AIGENTRY_MCP_PROJECT_ROOT ?? "";
  return raw.split(path.delimiter).filter(Boolean).filter((r) => path.isAbsolute(r))
    .map((r) => path.resolve(r));
}

/**
 * `project` is a **selector among configured roots**, never a free path: it must
 * equal a configured root exactly or name one by its basename. Returns null for
 * anything else, which the caller reports as an argument failure.
 */
export function selectRoot(project, env) {
  const roots = configuredRoots(env);
  if (roots.length === 0) return { refused: "no project root configured" };
  if (project === undefined) {
    // Several roots and nothing said is not a selection. Taking the first
    // would make an unanswered question read as an answered one.
    if (roots.length === 1) return { root: roots[0] };
    return { refused: "project must name one of the configured project roots; " +
      String(roots.length) + " are configured and none was named" };
  }
  if (typeof project !== "string") return { refused: "project must be a string" };
  const matches = roots.filter((r) => r === path.resolve(project) || path.basename(r) === project);
  if (matches.length === 0) return { refused: "project must name a configured project root" };
  // Two configured roots can share a basename. Choosing one of them
  // silently is the outcome this refuses.
  if (matches.length > 1) {
    return { refused: "project names " + String(matches.length) +
      " configured project roots; name the one you mean exactly" };
  }
  return { root: matches[0] };
}

/**
 * The selector an operator may use for a root, and the only form that appears
 * in an answer. Never an absolute path: the caller learns which root was
 * read without learning where the filesystem keeps it.
 */
export function rootSelector(root) {
  return path.basename(root);
}

/**
 * Open a file for reading without following a final link.
 *
 * Windows has no `O_NOFOLLOW`, and an undefined flag would drop the refusal in
 * silence. There the name is inspected first and the opened file must be the one
 * inspected. That is not atomic, as the flag is. `noFollow` is a parameter so a
 * case can reach the second route on any system.
 */
export function openUnlinked(file, noFollow = fs.constants.O_NOFOLLOW ?? null) {
  if (noFollow !== null) return fs.openSync(file, fs.constants.O_RDONLY | noFollow);
  const named = fs.lstatSync(file, { bigint: true });
  if (!named.isFile()) throw new Error("not a plain file");
  const handle = fs.openSync(file, fs.constants.O_RDONLY);
  if (fs.fstatSync(handle, { bigint: true }).ino !== named.ino) {
    fs.closeSync(handle);
    throw new Error("the file changed while it was opened");
  }
  return handle;
}

/** Read-only context lookup for the additive tool (case 10, B04-N). */
export function sessionContext(args, env) {
  const id = args.session_id;
  if (!validSessionId(id)) {
    return { refused: "session_id must match " + String(SESSION_ID) +
      " and may not be " + RESERVED_SESSION_IDS.join(" or ") };
  }
  if (configuredRoots(env).length === 0) {
    return { found: false, session_id: id, reason: "no project root configured" };
  }
  const selected = selectRoot(args.project, env);
  if (selected.refused) return { refused: selected.refused };
  const root = selected.root;
  const selector = rootSelector(root);
  // Belt and braces after the name check, and reachable on its own.
  if (!containsSession(root, id)) {
    return { refused: "resolved path is outside the configured project root" };
  }
  // `path.resolve` follows no links while `existsSync`/`readFileSync` do,
  // so the textual test above decides nothing about where the bytes come from.
  // Resolve the real path of every existing component and require the session
  // directory to be exactly the one under the real root - a link anywhere in
  // the chain is refused rather than followed.
  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return { refused: "the configured project root cannot be resolved" };
  }
  const dir = path.join(root, "sessions", id);
  let realDir;
  try {
    realDir = fs.realpathSync(dir);
  } catch (error) {
    // Absent is absent; it is not a refusal and not a success.
    if (error && error.code === "ENOENT") {
      return { found: false, session_id: id, project: selector };
    }
    return { refused: "the session directory cannot be resolved" };
  }
  if (realDir !== path.join(realRoot, "sessions", id)) {
    return { refused: "resolved path is outside the configured project root" };
  }
  // And open the file itself without following a final link.
  const file = path.join(realDir, "context.json");
  let text;
  let handle;
  try {
    handle = openUnlinked(file);
    text = fs.readFileSync(handle, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { found: false, session_id: id, project: selector };
    // ELOOP (macOS/Linux) or EMLINK (BSD) is a planted final link.
    return { refused: "the session context file cannot be read as a plain file" };
  } finally {
    if (handle !== undefined) {
      try { fs.closeSync(handle); } catch { /* already closed */ }
    }
  }
  // A file that is not JSON is a stated answer, not a throw: throwing would
  // leave the request to the last-resort handler, which can only say "internal
  // error". The parser's message quotes a fragment of the offending text, so it
  // is not carried into the answer and not written to the diagnostic either.
  let context;
  try {
    context = JSON.parse(text);
  } catch {
    return { refused: "the session context file is not valid JSON" };
  }
  return { found: true, session_id: id, project: selector, context };
}

/**
 * Execute one validated call. No transport exists in this unit, so a telepty
 * tool answers `blocked`; a write additionally records its intent and refuses to
 * repeat it before a receipt comparison.
 */
export function execute(name, args, env, pre = null) {
  if (name === `${NAMES.toolPrefix}get_session_context`) {
    const answer = sessionContext(args, env);
    // A refused argument is an argument failure, in the same shape as validate's
    // no path, no file content, no partial answer.
    if (answer.refused) {
      return textResult(`MCP error -32602: Invalid arguments for tool ${name}: ${answer.refused}`,
        true);
    }
    return textResult(JSON.stringify(answer));
  }
  if (WRITE_TOOLS.includes(name)) {
    const { withheld, key } = pre ?? prepareWrite(name, args, env);
    if (withheld) {
      return textResult(JSON.stringify({
        blocked: "receipt comparison required",
        key,
        detail: "an earlier attempt was recorded and never confirmed; not replayed",
      }), true);
    }
    return textResult(JSON.stringify({ blocked: "no transport configured", key }), true);
  }
  return textResult(JSON.stringify({ blocked: "no transport configured", tool: name }), true);
}

/**
 * Record the intent of a write BEFORE anything is transmitted, and refuse to
 * repeat an intent no receipt has confirmed. Called once per attempt.
 */
export function prepareWrite(name, args, env) {
  const key = writeKey(name, args);
  const journal = readJournal(journalPath(env));
  const intended = journal.some((r) => r.key === key && r.phase === "intent");
  const applied = journal.some((r) => r.key === key && r.phase === "applied");
  if (intended && !applied) {
    appendJournal(env, { phase: "withheld", key, tool: name });
    return { withheld: true, key };
  }
  appendJournal(env, { phase: "intent", key, tool: name });
  return { withheld: false, key };
}

/**
 * Test-only scheduling, env-gated, never part of the tool surface. Two phases,
 * because a cancel and a transport cut land in different ones:
 *   AIGENTRY_MCP_TEST_DELAY      — before the write is prepared (cancellable)
 *   AIGENTRY_MCP_TEST_SEND_DELAY — after the intent exists (in flight)
 */
const readDelay = (variable, name, env) => {
  if (!env[variable]) return 0;
  try { return Number(JSON.parse(env[variable])[name] ?? 0); } catch { return 0; }
};
const delayFor = (name, env) => readDelay("AIGENTRY_MCP_TEST_DELAY", name, env);
const sendDelayFor = (name, env) => readDelay("AIGENTRY_MCP_TEST_SEND_DELAY", name, env);

/**
 * The protocol core, independent of any stream so it can be exercised directly.
 * `send` receives one JSON-RPC object; nothing else ever reaches stdout.
 */
export class Server {
  constructor({ send, env = process.env }) {
    this.send = send;
    this.env = env;
    this.initialized = false;
    this.cancellationNegotiated = false;
    this.cancelled = new Set();
    this.inFlight = new Set();
  }

  reply(id, result) {
    if (this.cancelled.has(id)) { this.cancelled.delete(id); return; }
    this.send({ jsonrpc: "2.0", id, result });
  }

  error(id, code, message) {
    if (this.cancelled.has(id)) { this.cancelled.delete(id); return; }
    this.send({ jsonrpc: "2.0", id, error: { code, message } });
  }

  async handle(msg) {
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return;
    const { id, method, params } = msg;
    switch (method) {
      case "initialize": {
        this.cancellationNegotiated = params?.capabilities?.experimental?.cancellation === true;
        return this.reply(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: NAMES.serverName, version: NAMES.serverVersion },
        });
      }
      case "notifications/initialized":
        this.initialized = true;
        return;
      case "notifications/cancelled": {
        const target = params?.requestId;
        if (!this.cancellationNegotiated) {
          diagnostic(`cancel for id=${target} ignored: not negotiated`, this.env);
          return;
        }
        if (this.inFlight.has(target)) this.cancelled.add(target);
        return;
      }
      case "tools/list":
        return this.reply(id, { tools: TOOLS.map((t) => ({ ...t })) });
      case "tools/call":
        return this.callTool(id, params);
      default:
        return this.error(id, -32601, `Method not found: ${method}`);
    }
  }

  async callTool(id, params) {
    const asked = params?.name;
    const name = NAMES.aliases[asked] ?? asked;
    const tool = TOOLS.find((t) => t.name === name);
    // case 6: an unknown name never reaches a tool — protocol layer, and
    // deliberately distinct from the argument failure of case 5.
    if (!tool) return this.error(id, -32601, `Tool not found: ${asked}`);
    const args = params?.arguments ?? {};
    const bad = validate(tool, args);
    if (bad) return this.reply(id, textResult(bad, true));
    this.inFlight.add(id);
    try {
      // A cancel must stop the *effect*, not only the reply, so
      // the delay comes first and the cancel is checked before the intent is
      // recorded. Nothing has been written or transmitted at this point.
      const ms = delayFor(name, this.env);
      if (ms > 0) await new Promise((r) => setTimeout(r, Math.min(ms, 2000)));
      if (this.cancelled.has(id)) { this.cancelled.delete(id); return; }
      // a write records its intent before anything is transmitted (case 11)
      const pre = WRITE_TOOLS.includes(name) ? prepareWrite(name, args, this.env) : null;
      // Time spent in flight, i.e. after the intent exists. A cut here is what
      // case 11 measures, and a cancel arriving now is too late to unsend the
      // write: the recorded intent is left for a receipt comparison.
      const sending = sendDelayFor(name, this.env);
      if (sending > 0) await new Promise((r) => setTimeout(r, Math.min(sending, 2000)));
      if (this.cancelled.has(id)) { this.cancelled.delete(id); return; }
      return this.reply(id, execute(name, args, this.env, pre));
    } catch (error) {
      // A throw must not be logged and dropped, which would leave the id
      // unanswered for ever. An id-carrying request always gets an answer.
      diagnostic(`tools/call failed for id=${id}: ${error.message}`, this.env);
      return this.error(id, -32603, "internal error");
    } finally {
      this.inFlight.delete(id);
    }
  }
}

/** Bind a Server to stdin/stdout. Each message is handled concurrently (case 7). */
export function serve({ input = process.stdin, output = process.stdout, env = process.env } = {}) {
  const server = new Server({ send: (m) => output.write(JSON.stringify(m) + "\n"), env });
  let buf = "";
  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch {
        diagnostic("unparseable line on stdin, dropped", env);
        continue;
      }
      // no await: an answer never waits for an earlier one. A throw that
      // escapes `handle` still answers an id-carrying request — the
      // per-method catches are inside, this is the last resort.
      server.handle(msg).catch((e) => {
        diagnostic(`handler failure: ${e.message}`, env);
        if (msg && msg.id !== undefined && msg.id !== null) {
          server.error(msg.id, -32603, "internal error");
        }
      });
    }
  });
  // A cut transport ends the process. Nothing is retried and nothing is
  // replayed: the recorded intent is left for a receipt comparison.
  input.on("end", () => { diagnostic("stdin ended; no write is replayed", env); process.exit(0); });
  if (env.AIGENTRY_MCP_DIAGNOSTIC === "1") {
    diagnostic(`forced diagnostic: home=${env.HOME} secret=${env.AIGENTRY_MCP_FAKE_SECRET}`, env);
  }
  return server;
}

/**
 * Was this file started as the program, rather than imported? The loader names
 * a module by its real path, so both sides are compared with links resolved. A
 * name that does not resolve is not a file anyone started.
 */
function startedAs(program) {
  if (!program) return false;
  try {
    return fs.realpathSync(program) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (startedAs(process.argv[1])) serve();
