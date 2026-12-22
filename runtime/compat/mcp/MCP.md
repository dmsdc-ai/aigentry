# MCP-01–10 — the aigentry MCP stdio surface and its allowed differences

Companion to `../http/HTTP.md` and `../sdk/`, written for **E2E09 step 5**
(`10-journeys.md:41`): the row list CLI·MCP·SDK·HTTP-01–10 is compared against.
Before U6 no `MCP-0*` id existed anywhere in the tree, so the allowed-difference
list covered CLI/SDK/HTTP only.

Surface under test: `runtime/adapter/mcp-stdio.mjs`, measured by
`aigentry-mcp.test.mjs` (13 cases). Compatibility target: the staged **telepty
0.11.4** server exactly as `../stdio/mcp-stdio.test.mjs` records it. No live
daemon, no credential, no port — the entry imports no network module at all.

## The rows

| Id | Surface | aigentry entry | telepty 0.11.4 | Allowed difference |
|---|---|---|---|---|
| `MCP-01` | `initialize` | protocol `2024-11-05`, `capabilities.tools {listChanged:true}`, id echoed | identical | **`serverInfo`** is `{name:"aigentry-mcp", version:"0.0.0-provisional"}` vs `{name:"telepty", version:"0.11.4"}` — the only initialize difference (names provisional) |
| `MCP-02` | stdout channel | JSON-RPC lines only; diagnostics on stderr, masked (no path, no secret) | stdout protocol-only; stderr empty in the sampled run | aigentry **emits** masked stderr when a diagnostic is forced; telepty emitted none. stdout: no difference (`B.md:69`) |
| `MCP-03` | `tools/list` names | the telepty four, in order, then additive `aigentry_*` | exactly the four | **additive tools only**; no telepty name renamed, removed or reordered |
| `MCP-04` | `tools/list` schemas | byte-identical required/optional sets, `maxLength` 513/256, `inject_id.format:"uuid"`, `no_enter.default:false`, `additionalProperties:false` | same | none — a change here is a compatibility break, not a refactor |
| `MCP-05` | unknown tool name | **JSON-RPC error** `-32601 Tool not found: <name>` | tool result with `isError:true`, text `MCP error -32602: Tool <name> not found` | **layer differs**: aigentry answers at the protocol layer, keeping an unknown *name* distinct from bad *arguments* |
| `MCP-06` | missing required argument | tool result, `isError:true`, text carries `-32602`, `Invalid arguments for tool <name>` and the `"path"` of the missing key | same shape | none — the original error layer is preserved (B04-X) |
| `MCP-07` | concurrency | each answer carries its own id and tool; a later request may answer first | two in-flight invalid requests stay bound to their ids | none measured (B04-B); aigentry additionally shows genuine out-of-order completion |
| `MCP-08` | cancellation | `notifications/cancelled` honoured **only** when the client negotiated `capabilities.experimental.cancellation`; cancelled id gets no answer, other requests unaffected; an un-negotiated cancel is ignored with a stderr note | not sampled on the staged server | aigentry-only behaviour, as `B.md:67` requires |
| `MCP-09` | writes after a transport cut | a write records an **intent** before transmitting; after a cut the same arguments answer `receipt comparison required` and are **never replayed** | not sampled | aigentry-only guard (`B.md:67`); the synthetic journal is local, there is no daemon |
| `MCP-10` | tool execution | no transport is configured in this unit: a validated telepty call answers `blocked: no transport configured`; `aigentry_get_session_context` answers `found=false` with the id echoed for an absent project (B04-N) | the staged server reaches a real daemon | **not a product claim**: operational execution is out of U6's scope |

## Bounds of this list

- `14-audit.md:26` — the entry shares **no** request shape with the internal
  JSON Lines transport: it imports no engine client and is not reachable from
  `route()`. It is an adapter beside `cli.mjs`.
- Provisional names (bin `aigentry-mcp`, `serverInfo.name`, tool prefix
  `aigentry_`, and the accepted-but-unlisted alias `brain_get_session_context`)
  live in one place, `NAMES` in `mcp-stdio.mjs`, and are registered nowhere.
- Telepty-comparison runs need `AIGENTRY_STDIO_FIXTURE`; with it absent those
  cases are **blocked, not passing** (`../stdio/harness.mjs:15`). The 13 rows
  above were measured against the aigentry entry itself.
- No release acceptance is claimed here.
