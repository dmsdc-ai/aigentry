// Characterization of the staged telepty 0.11.4 MCP stdio server.
// Contract source: S3 (PTY mcp-server/index.mjs 126,158,200,223) + B04-CH/-X/-B.
// NEVER dispatches a real operation: only initialize, initialized, tools/list and
// calls that fail argument/name validation before any fetch.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixtureRoot, StdioClient } from "./harness.mjs";

const ROOT = fixtureRoot();
const PROTOCOL = "2024-11-05";

async function withClient(fn) {
  const c = new StdioClient(ROOT);
  try { return await fn(c); } finally { await c.close(); }
}

async function handshake(c) {
  const init = await c.request(1, "initialize", {
    protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "compat-suite", version: "0" },
  });
  c.notify("notifications/initialized");
  return init;
}

test("C1 initialize frame is pinned (B04-CH)", async () => {
  await withClient(async (c) => {
    const init = await handshake(c);
    assert.equal(init.jsonrpc, "2.0");
    assert.equal(init.id, 1);
    assert.equal(init.result.protocolVersion, PROTOCOL);
    assert.deepEqual(init.result.capabilities.tools, { listChanged: true });
    assert.deepEqual(init.result.serverInfo, { name: "telepty", version: "0.11.4" });
  });
});

test("C2 tools/list names and arity match S3 (D06-CH recount)", async () => {
  await withClient(async (c) => {
    await handshake(c);
    const res = await c.request(2, "tools/list", {});
    const names = res.result.tools.map((t) => t.name);
    // Measured on this staged copy: 4, not the 6 of the earlier un-reverified survey.
    assert.equal(names.length, 4);
    assert.deepEqual(names, [
      "telepty_list_sessions",
      "telepty_session_status",
      "telepty_diagnose_session",
      "telepty_inject_session",
    ]);
  });
});

test("C3 input schemas match S3 required/optional sets", async () => {
  await withClient(async (c) => {
    await handshake(c);
    const res = await c.request(2, "tools/list", {});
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

    for (const n of ["telepty_session_status", "telepty_diagnose_session", "telepty_inject_session"]) {
      assert.equal(by[n].additionalProperties, false, `${n} must reject extra fields`);
    }
  });
});

test("C4 missing required argument -> isError content, never the JSON-RPC error layer (B04-X)", async () => {
  await withClient(async (c) => {
    await handshake(c);
    const res = await c.request(3, "tools/call", { name: "telepty_session_status", arguments: {} });
    assert.equal(res.error, undefined, "staged build reports this as a tool result, not a protocol error");
    assert.equal(res.result.isError, true);
    const text = res.result.content[0].text;
    assert.match(text, /-32602/);
    assert.match(text, /Invalid arguments for tool telepty_session_status/);
    assert.match(text, /"path":\s*\[\s*"session_id"\s*\]/);
  });
});

test("C5 unknown tool keeps the same error layer and forwards no write (B04-X)", async () => {
  await withClient(async (c) => {
    await handshake(c);
    const res = await c.request(4, "tools/call", { name: "no_such_tool", arguments: {} });
    assert.equal(res.error, undefined);
    assert.equal(res.result.isError, true);
    assert.equal(res.result.content[0].text, "MCP error -32602: Tool no_such_tool not found");
  });
});

test("C6 two in-flight invalid requests stay bound to their own ids (B04-B)", async () => {
  await withClient(async (c) => {
    await handshake(c);
    const [a, b] = await Promise.all([
      c.request(10, "tools/call", { name: "telepty_inject_session", arguments: {} }),
      c.request(11, "tools/call", { name: "no_such_tool", arguments: {} }),
    ]);
    assert.equal(a.id, 10);
    assert.match(a.result.content[0].text, /telepty_inject_session/);
    assert.equal(b.id, 11);
    assert.match(b.result.content[0].text, /no_such_tool not found/);
  });
});

test("C7 stdout stays protocol-only and stderr carries no diagnostics here (B04 boundary)", async () => {
  await withClient(async (c) => {
    await handshake(c);
    await c.request(2, "tools/list", {});
    for (const line of c.stdout.split("\n").filter(Boolean)) {
      const m = JSON.parse(line);
      assert.equal(m.jsonrpc, "2.0");
    }
    assert.equal(c.stderr, "");
  });
});

test("C8 child exits on close; no stray process left behind", async () => {
  const c = new StdioClient(ROOT);
  await handshake(c);
  const pid = c.child.pid;
  await c.close();
  assert.equal(c.child.signalCode, "SIGKILL");
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

// C9 reads package metadata only: the root's package file and its installed
// dependency versions. It starts no server and says nothing about a connection.
// The packaged fixture is a recorded replay and redistributes no telepty or
// dependency bytes, so this one case takes a separate root of published
// packages from AIGENTRY_STDIO_METADATA_FIXTURE, which
// .github/fixtures/stdio/stage.mjs builds. Without that variable it reads the
// stdio root itself, as a live telepty root carries these files. With neither,
// it fails in CI; elsewhere it is a skip with the reason named: node counts it
// under `# skipped`, never under `# pass`, and the other eight cases still run.
test("C9 cached dependency versions differ from package.json declarations", (t) => {
  const metadata = process.env.AIGENTRY_STDIO_METADATA_FIXTURE;
  const given = metadata !== undefined;
  const root = given ? metadata : ROOT;
  if (given) {
    assert.ok(path.isAbsolute(root), `AIGENTRY_STDIO_METADATA_FIXTURE must be absolute: ${root}`);
    t.diagnostic(`C9 reads package metadata only, from ${root}: no server, no connection`);
  }
  const manifest = path.join(root, "package.json");
  if (!given && !fs.existsSync(manifest)) {
    assert.notEqual(process.env.CI, "true", "BLOCKED C9: AIGENTRY_STDIO_METADATA_FIXTURE is not "
      + "set; in CI .github/fixtures/stdio/stage.mjs has to run before this suite");
    t.diagnostic(`BLOCKED C9: ${ROOT} carries no package.json, so it is not a live `
      + "telepty root; this case needs one, or AIGENTRY_STDIO_METADATA_FIXTURE, to pass");
    t.skip("BLOCKED: needs package metadata (no package.json at the fixture root)");
    return;
  }
  const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const read = (n) => JSON.parse(
    fs.readFileSync(path.join(root, "node_modules", n, "package.json"), "utf8")).version;
  // Recorded mismatch of this staged copy only; not a statement about any release.
  assert.equal(pkg.dependencies["@modelcontextprotocol/sdk"], "^1.32.0");
  assert.equal(read("@modelcontextprotocol/sdk"), "1.29.0");
  assert.equal(pkg.dependencies.zod, "^4.6.6");
  assert.equal(read("zod"), "3.25.76");
});
