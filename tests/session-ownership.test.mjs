import test from "node:test";
import assert from "node:assert/strict";
import { collectEvidence } from "../modules/terminals/evidence.mjs";
import { sessionAction, sessionState } from "../apps/server/sessions.mjs";

const target = Object.freeze({
  id: "worker", role: "tester", cli: "codex", taskId: "42", state: "running", host: "iterm2",
});
const targeted = ["pause", "resume", "approve", "stop", "delegate"];
const request = action => ({
  action, sessionId: target.id, ...(action === "delegate" ? { taskId: "#42" } : {}),
});

function fixture(action, { proof = {}, authority = "unit", legacy = false, task = "42" } = {}) {
  const evidence = collectEvidence({
    platform: "darwin", cwd: "/unit", stdin: { isTTY: true }, stdout: { isTTY: true },
    env: {
      TERM: "xterm", TERM_PROGRAM: "iTerm.app", ITERM_SESSION_ID: "unit",
      AIGENTRY_SESSION_ATTENDED: "1", AIGENTRY_WORKER_ATTEMPT: "current",
      ...(legacy ? { AIGENTRY_TASK: task, AIGENTRY_SID: "caller", AIGENTRY_TARGET_CWD: "/unit" }
        : { AIGENTRY_TASK_ID: task, AIGENTRY_WORKER_SESSION_ID: "caller", AIGENTRY_WORKSPACE: "/unit" }),
    },
  });
  const calls = [];
  let rows = [target];
  const adapter = {
    hostId: target.host, hostName: "iTerm2", capabilities: [],
    proof: {
      task, sid: "caller", workspace: "/unit", attempt: "current",
      foreground: true, authority: { id: "unit" }, scope: [action], ...proof,
    },
    async listSessions() { return rows.map(row => ({ ...row })); },
    async perform(fields) {
      calls.push({ ...fields });
      if (fields.action === "create") {
        return { ...target, id: "new", taskId: fields.taskId, role: fields.role, cli: fields.cli };
      }
      return rows.find(row => row.id === fields.sessionId) ?? null;
    },
  };
  const options = { adapter, evidence, authority, now: () => "2026-12-15T00:00:00Z" };
  return {
    calls, replace(next) { rows = next; },
    list: () => sessionState(options),
    act: body => sessionAction(body, options),
  };
}

async function listed(f) {
  const state = await f.list();
  assert.equal(state.capabilities.sessions, true);
  assert.equal(state.sessions.length, 1);
  assert.equal(state.sessions[0].id, target.id);
  assert.equal(f.calls.length, 0);
  return state.sessions[0];
}

// Measure dispatch even if the performer subsequently returns an invalid record.
async function denied(t, f, body, code) {
  const result = await f.act(body);
  t.diagnostic(`unauthorizedPerform=${f.calls.length}`);
  assert.equal(f.calls.length, 0);
  assert.equal(result.status, 503);
  assert.ok(result.body.code);
  if (code) assert.equal(result.body.code, code);
}

for (const action of targeted) {
  for (const [label, taskId] of [["foreign", "43"], ["unassigned", null]]) {
    test(`ownership / ${action} / ${label}`, async t => {
      const f = fixture(action);
      f.replace([{ ...target, taskId }]);
      await denied(t, f, request(action));
    });
  }

  for (const [label, rows] of [
    ["removed", []], ["reassigned", [{ ...target, taskId: "43" }]],
  ]) {
    test(`ownership / ${action} / stale ${label}`, async t => {
      const f = fixture(action);
      assert.equal((await listed(f)).taskId, "42");
      f.replace(rows);
      await denied(t, f, request(action));
    });
  }

  test(`allowed / ${action} / owned target`, async t => {
    const f = fixture(action);
    assert.equal((await listed(f)).role, target.role);
    const result = await f.act(request(action));
    t.diagnostic(`permittedPerform=${f.calls.length}`);
    assert.deepEqual(f.calls, [{
      action, sessionId: target.id, host: target.host,
      taskId: action === "delegate" ? "42" : null, role: null, cli: null,
    }]);
    assert.equal(result.status, 200);
    assert.equal(result.body.receipt.sessionId, target.id);
    assert.equal(result.body.receipt.task, "42");
  });
}

for (const [label, body] of [
  ["conflicting role", { ...request("pause"), role: "builder" }],
  ["conflicting task", { ...request("pause"), taskId: "43" }],
  ["foreign delegation", { ...request("delegate"), taskId: "43" }],
]) {
  test(`ownership / ${label}`, async t => {
    const f = fixture(body.action);
    await denied(t, f, body);
  });
}

for (const [code, options] of [
  ["authority-missing", { authority: "other" }],
  ["attempt-mismatch", { proof: { attempt: "expired" } }],
  ["task-mismatch", { proof: { task: "43" } }],
  ["sid-mismatch", { proof: { sid: "other" } }],
  ["workspace-mismatch", { proof: { workspace: "/other" } }],
  ["scope-denied", { proof: { scope: ["stop"] } }],
]) {
  test(`gate / ${code}`, async t => {
    const f = fixture("pause", options);
    if (code === "scope-denied") await listed(f);
    else {
      const state = await f.list();
      assert.equal(state.capabilities.sessions, false);
      assert.deepEqual(state.sessions, []);
      assert.equal(state.code, code);
    }
    await denied(t, f, request("pause"), code);
  });
}

for (const [taskId, expected] of [[42, "42"], ["#642.2", "642.2"]]) {
  test(`allowed / legacy create / ${typeof taskId}`, async t => {
    const f = fixture("create", { legacy: true, task: expected });
    f.replace([]);
    const result = await f.act({ action: "create", taskId, role: "builder", cli: "claude-code" });
    t.diagnostic(`permittedPerform=${f.calls.length}`);
    assert.equal(result.status, 200);
    assert.equal(result.body.receipt.task, expected);
    assert.equal(result.body.session.taskId, expected);
    assert.deepEqual(f.calls, [{
      action: "create", sessionId: null, taskId: expected, role: "builder", cli: "claude-code", host: target.host,
    }]);
  });
}

test("ownership / legacy task 42 cannot create #642.2", async t => {
  const f = fixture("create", { legacy: true });
  f.replace([]);
  await denied(t, f, { action: "create", taskId: "#642.2", role: "builder", cli: "claude-code" });
});
