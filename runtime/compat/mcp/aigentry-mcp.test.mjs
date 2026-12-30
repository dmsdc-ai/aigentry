// The aigentry MCP stdio entry (E2E09 step 5).
// Offline only: no port, no credential, no daemon, no network. The entry under
// test is spawned as a child over a pipe; every path it may touch is a fresh
// temp root created here and removed afterwards.
//
// Telepty-comparison cases (C3t) report *blocked* when AIGENTRY_STDIO_FIXTURE is
// absent (stdio/harness.mjs:15 discipline); cases 1-13 always run.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.resolve(HERE, "../../adapter/mcp-stdio.mjs");
const PROTOCOL = "2024-11-05";

/** Telepty 0.11.4's four tools, recounted from stdio/mcp-stdio.test.mjs:38-52. */
const TELEPTY_TOOLS = [
  "telepty_list_sessions",
  "telepty_session_status",
  "telepty_diagnose_session",
  "telepty_inject_session",
];

function tmpRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `r75u6-${tag}-`));
}

function walk(dir) {
  const out = [];
  const rec = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      out.push(r);
      if (e.isDirectory()) rec(path.join(d, e.name), r);
    }
  };
  if (fs.existsSync(dir)) rec(dir, "");
  return out.sort();
}

function readLines(p) {
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

class Client {
  constructor(extraEnv = {}) {
    this.home = tmpRoot("home");
    this.stdout = "";
    this.stderr = "";
    this.pending = new Map();
    this.messages = [];
    this.child = spawn(process.execPath, [ENTRY], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin", HOME: this.home, NODE_ENV: "test", ...extraEnv },
    });
    this.child.stderr.on("data", (d) => { this.stderr += d; });
    this.exited = null;
    this.child.on("error", (e) => { this.fail(new Error(`entry failed to spawn: ${e.message}`)); });
    this.child.on("exit", (code, signal) => {
      this.exited = { code, signal };
      if (signal !== "SIGKILL") {
        this.fail(new Error(
          `entry exited (code=${code} signal=${signal}) before answering; stderr: ${this.stderr.trim() || "(empty)"}`));
      }
    });
    this.child.stdin.on("error", () => {});
    let buf = "";
    this.child.stdout.on("data", (d) => {
      this.stdout += d; buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        this.messages.push(msg);
        const r = this.pending.get(msg.id);
        if (r) { this.pending.delete(msg.id); r(msg); }
      }
    });
  }

  /** Reject every in-flight request: the entry can no longer answer. */
  fail(err) {
    for (const [, r] of this.pending) r(err);
    this.pending.clear();
  }

  notify(method, params) { this.write({ jsonrpc: "2.0", method, params }); }

  write(obj) { this.child.stdin.write(JSON.stringify(obj) + "\n"); }

  request(id, method, params, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout on id=${id} ${method}`)), timeoutMs);
      this.pending.set(id, (m) => {
        clearTimeout(t);
        if (m instanceof Error) reject(m); else resolve(m);
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  async close() {
    if (!this.exited) {
      this.child.kill("SIGKILL");
      await new Promise((r) => {
        if (this.exited) return r();
        this.child.once("exit", r);
      });
    }
    fs.rmSync(this.home, { recursive: true, force: true });
  }
}

async function withClient(fn, extraEnv) {
  const c = new Client(extraEnv);
  try { return await fn(c); } finally { await c.close(); }
}

async function handshake(c, capabilities = {}) {
  const init = await c.request(1, "initialize", {
    protocolVersion: PROTOCOL, capabilities,
    clientInfo: { name: "compat-suite", version: "0" },
  });
  c.notify("notifications/initialized");
  return init;
}

const call = (c, id, name, args, timeout) =>
  c.request(id, "tools/call", { name, arguments: args }, timeout);

test("U6-01 initialize is pinned and answers the id it was given (B04-CH)", async () => {
  await withClient(async (c) => {
    const init = await handshake(c);
    assert.equal(init.jsonrpc, "2.0");
    assert.equal(init.id, 1);
    assert.equal(init.result.protocolVersion, PROTOCOL);
    assert.deepEqual(init.result.capabilities.tools, { listChanged: true });
    assert.deepEqual(init.result.serverInfo,
      { name: "aigentry-mcp", version: "0.0.0-provisional" });
  });
});

test("U6-02 stdout is protocol-only; a forced diagnostic goes to stderr, masked", async () => {
  await withClient(async (c) => {
    await handshake(c);
    await c.request(2, "tools/list", {});
    await new Promise((r) => setTimeout(r, 50));
    const lines = c.stdout.split("\n").filter(Boolean);
    assert.ok(lines.length >= 2);
    for (const line of lines) assert.equal(JSON.parse(line).jsonrpc, "2.0");
    assert.match(c.stderr, /\[aigentry-mcp\] forced diagnostic/);
    assert.ok(!c.stderr.includes(c.home), "stderr must not leak the home path");
    assert.ok(!c.stderr.includes("s3cr3t-token-value"), "stderr must mask secret-shaped values");
    assert.match(c.stderr, /\[redacted\]/);
  }, { AIGENTRY_MCP_DIAGNOSTIC: "1", AIGENTRY_MCP_FAKE_SECRET: "s3cr3t-token-value" });
});

test("U6-03 tools/list keeps the telepty four unchanged, plus additive aigentry tools", async () => {
  await withClient(async (c) => {
    await handshake(c);
    const res = await c.request(2, "tools/list", {});
    const names = res.result.tools.map((t) => t.name);
    assert.deepEqual(names.slice(0, 4), TELEPTY_TOOLS, "telepty names and order unchanged");
    const additive = names.slice(4);
    assert.ok(additive.length >= 1, "at least one additive aigentry tool");
    for (const n of additive) assert.match(n, /^aigentry_/, "additive tools carry the prefix");

    const by = Object.fromEntries(res.result.tools.map((t) => [t.name, t.inputSchema]));
    assert.deepEqual(by.telepty_list_sessions.properties, {});
    assert.equal(by.telepty_list_sessions.required, undefined);
    assert.deepEqual(by.telepty_session_status.required, ["session_id"]);
    assert.deepEqual(Object.keys(by.telepty_session_status.properties), ["session_id"]);
    const diag = by.telepty_diagnose_session;
    assert.deepEqual(diag.required, ["target", "machine_id"]);
    assert.deepEqual(Object.keys(diag.properties),
      ["target", "machine_id", "session_epoch", "inject_id", "tcp_probe", "process_state"]);
    assert.equal(diag.properties.target.maxLength, 513);
    assert.equal(diag.properties.machine_id.maxLength, 256);
    assert.equal(diag.properties.inject_id.format, "uuid");
    const inj = by.telepty_inject_session;
    assert.deepEqual(inj.required, ["session_id", "text"]);
    assert.deepEqual(Object.keys(inj.properties), ["session_id", "text", "from", "no_enter"]);
    assert.equal(inj.properties.no_enter.default, false);
    for (const n of TELEPTY_TOOLS.slice(1)) assert.equal(by[n].additionalProperties, false);
  });
});

test("U6-04 tools/list deliberates nothing, generates no key, opens no connection", async () => {
  const project = tmpRoot("proj");
  fs.writeFileSync(path.join(project, "marker"), "x");
  const before = walk(project);
  await withClient(async (c) => {
    await handshake(c);
    await c.request(2, "tools/list", {});
    assert.deepEqual(walk(project), before, "project root unchanged by tools/list");
    assert.deepEqual(walk(c.home), [], "no key, config or cache written under HOME");
  }, { AIGENTRY_MCP_PROJECT_ROOT: project });
  fs.rmSync(project, { recursive: true, force: true });
  const src = fs.readFileSync(ENTRY, "utf8");
  for (const m of ["node:net", "node:http", "node:https", "node:tls", "node:dgram"]) {
    assert.ok(!src.includes(`"${m}"`) && !src.includes(`'${m}'`), `${m} must not be imported`);
  }
});

test("U6-05 missing required argument -> the original error layer, no write (B04-X)", async () => {
  const journal = path.join(tmpRoot("j"), "journal.ndjson");
  await withClient(async (c) => {
    await handshake(c);
    const res = await call(c, 3, "telepty_session_status", {});
    assert.equal(res.error, undefined, "argument failure stays a tool result, as telepty reports it");
    assert.equal(res.result.isError, true);
    const text = res.result.content[0].text;
    assert.match(text, /-32602/);
    assert.match(text, /Invalid arguments for tool telepty_session_status/);
    assert.match(text, /"path":\s*\[\s*"session_id"\s*\]/);
    // and a write-shaped call that fails validation records nothing
    const w = await call(c, 4, "telepty_inject_session", { session_id: "s" });
    assert.equal(w.result.isError, true);
    assert.equal(fs.existsSync(journal), false, "no write reached a module");
  }, { AIGENTRY_MCP_JOURNAL: journal });
  fs.rmSync(path.dirname(journal), { recursive: true, force: true });
});

test("U6-06 unknown tool is a protocol-level error, distinct from U6-05 (B04-X)", async () => {
  await withClient(async (c) => {
    await handshake(c);
    const res = await call(c, 5, "no_such_tool", {});
    assert.equal(res.result, undefined, "not a tool result");
    assert.equal(res.error.code, -32601);
    assert.match(res.error.message, /Tool not found: no_such_tool/);
    const arg = await call(c, 6, "telepty_session_status", {});
    assert.equal(arg.error, undefined, "the two failures sit on different layers");
  });
});

test("U6-07 two requests completing out of order keep their own id and tool (B04-B)", async () => {
  await withClient(async (c) => {
    await handshake(c);
    const slow = call(c, 10, "telepty_list_sessions", {});
    const fast = call(c, 11, "aigentry_get_session_context", { session_id: "absent" });
    const first = await Promise.race([slow.then(() => "slow"), fast.then(() => "fast")]);
    assert.equal(first, "fast", "the later request answered first");
    const [a, b] = await Promise.all([slow, fast]);
    assert.equal(a.id, 10);
    assert.match(a.result.content[0].text, /telepty_list_sessions/);
    assert.equal(b.id, 11);
    assert.match(b.result.content[0].text, /"session_id":"absent"/);
  }, { AIGENTRY_MCP_TEST_DELAY: JSON.stringify({ telepty_list_sessions: 300 }) });
});

const CANCELLABLE = { experimental: { cancellation: true } };

test("U6-08 a negotiated cancel drops only its own id; no duplicate success (B04-R)", async () => {
  await withClient(async (c) => {
    await handshake(c, CANCELLABLE);
    const cancelled = call(c, 20, "telepty_list_sessions", {}, 2000).then(
      () => "answered", (e) => e.message);
    const other = call(c, 21, "telepty_session_status", { session_id: "s" });
    c.notify("notifications/cancelled", { requestId: 20, reason: "test" });
    assert.equal((await other).id, 21, "the other request still terminates normally");
    assert.match(await cancelled, /timeout on id=20/, "the cancelled id gets no answer at all");
    assert.equal(c.messages.filter((m) => m.id === 20).length, 0, "no duplicate success for 20");
  }, { AIGENTRY_MCP_TEST_DELAY: JSON.stringify({ telepty_list_sessions: 400 }) });
});

test("U6-09 an un-negotiated cancel is ignored, not applied", async () => {
  await withClient(async (c) => {
    await handshake(c); // no cancellation capability
    const pending = call(c, 30, "telepty_list_sessions", {}, 3000);
    c.notify("notifications/cancelled", { requestId: 30, reason: "test" });
    const res = await pending;
    assert.equal(res.id, 30, "the request completes despite the cancel");
    assert.equal(res.result.isError, true);
    assert.match(c.stderr, /cancel for id=30 ignored: not negotiated/);
  }, { AIGENTRY_MCP_TEST_DELAY: JSON.stringify({ telepty_list_sessions: 200 }),
       AIGENTRY_MCP_DIAGNOSTIC: "0" });
});

test("U6-10 absent synthetic project -> found=false with the id echoed (B04-N)", async () => {
  const project = tmpRoot("proj");
  await withClient(async (c) => {
    await handshake(c);
    const res = await call(c, 40, "aigentry_get_session_context", { session_id: "no-such-session" });
    assert.equal(res.error, undefined, "an absent context is not an error");
    assert.equal(res.result.isError, false);
    const body = JSON.parse(res.result.content[0].text);
    // the answer names the root it looked in by its selector, never by its path
    assert.deepEqual(body,
      { found: false, session_id: "no-such-session", project: path.basename(project) });
    // the pre-prefix name of the spec is accepted as an alias, same answer
    const alias = await call(c, 41, "brain_get_session_context", { session_id: "no-such-session" });
    assert.deepEqual(JSON.parse(alias.result.content[0].text), body);
    assert.equal(alias.id, 41);
    assert.deepEqual(walk(project), [], "the lookup wrote nothing");
  }, { AIGENTRY_MCP_PROJECT_ROOT: project });
  fs.rmSync(project, { recursive: true, force: true });
});

/**
 * Wait until the journal holds a record, and return what it holds. A write
 * records its intent before anything is sent, so no record means the write has
 * not started and a record means it has. Bounded: a write that never gets there
 * fails here by name.
 */
async function journalled(journal, boundMs = 2000) {
  const deadline = Date.now() + boundMs;
  for (;;) {
    const records = readLines(journal);
    if (records.length > 0) return records;
    if (Date.now() >= deadline) throw new Error(`no write was recorded within ${boundMs} ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("U6-11 a cut transport replays no write before a receipt comparison", async () => {
  const dir = tmpRoot("jrnl");
  const journal = path.join(dir, "journal.ndjson");
  const env = {
    AIGENTRY_MCP_JOURNAL: journal,
    // the delay after the intent; the other one is before it, and a cut there
    // hits a write that never started
    AIGENTRY_MCP_TEST_SEND_DELAY: JSON.stringify({ telepty_inject_session: 1500 }),
  };
  const args = { session_id: "s1", text: "dummy" };
  // first attempt: cut the transport while the write is in flight
  await withClient(async (a) => {
    await handshake(a);
    const closed = new Promise((r) => a.child.once("close", r));
    // the limit is longer than the delay, so an answer despite the cut is seen
    const lost = call(a, 50, "telepty_inject_session", args, 3000).then(
      () => "answered", (e) => e.message);
    const atCut = await journalled(journal);
    assert.deepEqual(atCut.map((r) => r.phase), ["intent"], "the write is past its intent");
    assert.equal(a.messages.filter((m) => m.id === 50).length, 0, "and still in flight");
    a.child.stdin.destroy();
    assert.match(await lost, /entry exited \(code=0 signal=null\)/, "the answer never arrived");
    await closed; // everything the entry wrote has been read
    assert.equal(a.messages.filter((m) => m.id === 50).length, 0);
  }, env);
  const afterCut = readLines(journal);
  assert.deepEqual(afterCut.map((r) => r.phase), ["intent"], "the intent is recorded, nothing applied");

  // second attempt with the same arguments: withheld, not replayed
  await withClient(async (c) => {
    await handshake(c);
    const res = await call(c, 51, "telepty_inject_session", args);
    const body = JSON.parse(res.result.content[0].text);
    assert.equal(body.blocked, "receipt comparison required");
    assert.equal(body.key, afterCut[0].key, "same write key, so it is the same attempt");
  }, { AIGENTRY_MCP_JOURNAL: journal });
  const phases = readLines(journal).map((r) => r.phase);
  assert.deepEqual(phases, ["intent", "withheld"], "no second intent, no apply");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("U6-12 a restarted server answers U6-01 and U6-03 identically", async () => {
  const shot = async () => withClient(async (c) => {
    const init = await handshake(c);
    const list = await c.request(2, "tools/list", {});
    return { init: init.result, tools: list.result.tools };
  });
  const first = await shot();
  const second = await shot();
  assert.deepEqual(second, first, "a fresh process is byte-identical on both frames");
  assert.deepEqual(second.init.serverInfo, { name: "aigentry-mcp", version: "0.0.0-provisional" });
});

test("U6-13 MCP.md records MCP-01..10 and they are the only differences measured", () => {
  const md = fs.readFileSync(path.join(HERE, "MCP.md"), "utf8");
  const ids = [...md.matchAll(/\bMCP-(\d\d)\b/g)].map((m) => m[1]);
  const unique = [...new Set(ids)].sort();
  assert.deepEqual(unique, ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10"]);
  for (const id of unique) {
    assert.match(md, new RegExp(`\\| *\`?MCP-${id}\`? *\\|`), `MCP-${id} needs a row`);
  }
  // every row names a surface this unit actually measured
  assert.match(md, /E2E09/);
  assert.match(md, /0\.11\.4/);
});

