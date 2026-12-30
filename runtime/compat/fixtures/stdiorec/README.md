# `stdiorec/` — a replay, not a server

**What this is:** a replay of telepty 0.11.4 recorded on 2026-12-22, not a live
server. `recording.json` holds the exchanges a real staged telepty 0.11.4 root
was observed to make; `mcp-server/index.mjs` answers from that recording and
nothing else. The header in `recording.json` states the same thing, and
`runtime/compat/run.mjs` prints that header, so no CT log can read as live.

**Why:** the installed telepty root is 2967 files and ~100 third-party
packages. Controller decision (J15): nothing third-party is vendored. This
carries no telepty or dependency bytes — only the observed protocol answers.

**How it is used:** `run.mjs` sets `AIGENTRY_STDIO_FIXTURE` to this directory
when the caller sets none. An explicit value always wins, so a real root can
still be supplied.

**What it refuses.** A request whose method *and* parameters are not in the
recording is refused by name — a JSON-RPC `-32601` whose message is
`replay-fixture: no recorded exchange for <method> <params>` — and the child
exits **3**. A case cannot pass against a request the released server was never
observed to accept, which is the point: the suite checks that *our* side still
sends what that server took.

**No daemon was reached while recording.** The client was pointed at
`http://127.0.0.1:1`, with nothing listening. The one tool that would have
reached it (`telepty_list_sessions`) answered `Error listing sessions: fetch
failed`; that answer is kept in `header.daemonReach` and is not replayed.
Nothing was written to stderr during the recording.

**How a case that passes here is counted:** **replayed**, never live.

**Blocked, and named:** `C9 cached dependency versions differ from
package.json declarations` cannot be replayed — it reads `<root>/package.json`
and `<root>/node_modules/*/package.json`, and no third-party bytes are
redistributed. It is listed in `header.blocked`, because this recording can
never answer it. The case takes a separate root instead, for package metadata
only: `AIGENTRY_STDIO_METADATA_FIXTURE`, built by
`.github/fixtures/stdio/stage.mjs` from pinned public archives. Without that
root it fails in CI and is a named skip elsewhere.

**Re-recording:** `out/scripts/j15_record_stdio.mjs <real-root> <out-dir>`,
offline, against a staged root. It sends exactly the frames
`compat/stdio/mcp-stdio.test.mjs` sends and writes this file.
