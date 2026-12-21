// r75mcp-1 / task 1384 — stdio JSON-RPC harness for the staged telepty MCP server.
// Offline only: no ports, no credentials, no process.env forwarding, no tool call
// that could reach a daemon. Child is always killed by the caller.
import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

export function fixtureRoot() {
  const r = process.env.AIGENTRY_STDIO_FIXTURE;
  if (!r) throw new Error("AIGENTRY_STDIO_FIXTURE is not set (absolute stdio root required)");
  if (!path.isAbsolute(r)) throw new Error(`AIGENTRY_STDIO_FIXTURE must be absolute: ${r}`);
  const entry = path.join(r, "mcp-server", "index.mjs");
  if (!fs.existsSync(entry)) throw new Error(`missing dependency: ${entry} not found (blocked, not pass)`);
  return r;
}

// Env allowlist. HOME points at a fresh temp root so the server's config.json
// lookup finds nothing; no token, no TELEPTY_* value, nothing from process.env.
export function sandboxEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "r75mcp1-home-"));
  return { env: { PATH: "/usr/bin:/bin", HOME: home, NODE_ENV: "test" }, home };
}

export class StdioClient {
  constructor(root) {
    const { env, home } = sandboxEnv();
    this.home = home;
    this.stdout = "";
    this.stderr = "";
    this.pending = new Map();
    this.child = spawn(process.execPath, [path.join(root, "mcp-server", "index.mjs")], {
      cwd: root, stdio: ["pipe", "pipe", "pipe"], env,
    });
    this.child.stderr.on("data", (d) => { this.stderr += d; });
    let buf = "";
    this.child.stdout.on("data", (d) => {
      this.stdout += d; buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        const r = this.pending.get(msg.id);
        if (r) { this.pending.delete(msg.id); r(msg); }
      }
    });
  }

  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  request(id, method, params, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout on id=${id} ${method}`)), timeoutMs);
      this.pending.set(id, (m) => { clearTimeout(t); resolve(m); });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async close() {
    this.child.kill("SIGKILL");
    await new Promise((r) => this.child.once("exit", r));
    fs.rmSync(this.home, { recursive: true, force: true });
    return this.child.killed && this.child.exitCode === null;
  }
}
