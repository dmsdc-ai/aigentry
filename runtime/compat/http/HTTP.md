# B07 — Workbench HTTP handler characterization

Independent CH of the **real** `createHandler` from `../in/http-source`, executed
**entirely in memory**. **44 tests, 44 pass, 0 fail** (38 product characterization +
6 harness-hygiene). No product file modified.

## How it runs

`out/http/handler.test.mjs`, `node:test`, requires `AIGENTRY_HTTP_FIXTURE` as an
absolute WORK root. Portable: verified passing from an unrelated scratch cwd, and
it hard-fails when the variable is unset. Intended to live at
`runtime/compat/http/` — **not** wired into any auto runner yet.

- **Nothing listens.** No `http.createServer`, no socket, no port, no network.
  The handler is called as a function with a `Readable`-based `IncomingMessage`
  stand-in and a recording `ServerResponse` stand-in.
- **Synthetic store only.** Each test opens a fresh store under this run's private
  root. No operational queue, no product store, no real input.
- **No provider launched.** See the seam/coverage limits below.

## Temp, copy and cleanup discipline (preview-review items 1 and 2)

- **One private 0700 root per run** (`mkdtemp` under the real `tmpdir`); every
  scratch path is a uniquely named child of it. Asserted by `HYG`. Windows keeps no
  such mode, so there `HYG` asks for the real owner and access rules instead.
- **Imports go through `pathToFileURL`**, never a bare absolute path — see the
  file-URL section below.
- **Selective copy.** Only `apps/server`, `modules/tasks`, `modules/terminals` are
  staged. A broad recursive copy of the caller's tree is deliberately avoided, so
  `node_modules` and unrelated subtrees are never duplicated (asserted).
- **Symlinks refused.** Staging runs with `dereference: false` and a filter that
  fails on any symlink, and the staged tree is walked afterwards to confirm none
  exists. A copied link could point back at real source.
- **No writes into source.** The seam and the provider removal happen only in the
  copy; a test re-reads the fixture to confirm it still lacks the export and still
  has `sessions.mjs`.
- **Cleanup removes only what the run created**: `after()` recursively removes the
  run root and asserts it is gone. Measured: a dedicated `TMPDIR` probe held
  **0 entries** after a full run (previously a whole tree copy was left behind per
  run). Nothing pre-existing is ever removed.

## File URL resolution (characterized Red → Green)

Importing a **bare absolute path** is invalid as an ESM specifier on Windows
(`ERR_UNSUPPORTED_ESM_URL_SCHEME`) and silently misresolves on POSIX whenever the
path holds URL-significant characters. Measured against the pre-fix file:

| Temp root | Resolved as | Result |
|---|---|---|
| `red-#1384` | `red-` (`#` opened a fragment) | `ERR_MODULE_NOT_FOUND` |
| `red-%32pct` | `red-2pct` (`%32` decoded to `2`) | `ERR_MODULE_NOT_FOUND` |

After wrapping the three specifiers in `pathToFileURL` (mirroring
`bin/aigentry.js:71`), the whole suite passes under `#1384`, `%32pct` and
`a#1-%32` temp roots. The `HYG` group keeps this Red standing: it asserts the
specifier is a `file:` URL, asserts the encode/decode round-trip for seven
reserved-character shapes, and asserts that importing the **bare** path still
rejects — so the defect cannot silently return.

## Seam limitation (the one deviation off Windows, as authorized)

On Windows there is a second one: the scratch copies of the two store modules import the
POSIX model in `../support/` for owner, mode, two open flags and directory flush. The model
also replaces the volume id of an open file, which only the backup code reads. The 38 product
cases then end in `[POSIX model]` and show the captured logic only. In particular `durable: true` in
HTTP-04 is no statement about Windows, which refuses the directory flush. Seven more cases run
there (`WIN-NATIVE`, `WIN-MODEL`, `WIN-LEDGER`). See "Windows" in `../README.md`.

`createHandler` is module-private (`main.mjs:161`). Each run copies the needed WORK
subtrees to a unique private scratch dir and appends exactly one line —
`export { createHandler };` — to the **scratch** copy. The fixture is read-only:
verified after the run that `in/http-source/apps/server/main.mjs` contains no such
export and `sessions.mjs` is still present.

The test asserts both that the private factory still exists and that it is *not*
already exported, so this workaround fails loudly if the product adopts a real
seam and should then be deleted.

## Harness-hygiene group (`HYG`, 6 tests)

| Test | Guards |
|---|---|
| specifiers are file URLs | `file:` protocol, not a bare path |
| URL-significant characters | round-trip for `#`+digits, `%NN`, `?`, space; naive form must still misresolve |
| staged module under reserved path | real import from `reserved-#1384-%32`; bare-path import must reject |
| selective copy, no symlink | only needed subtrees; no `node_modules`; no symlink anywhere |
| private run root | 0700 (Windows: real owner and access rules), every scratch path under it, scratch outside the source |
| source untouched | fixture lacks the seam and keeps `sessions.mjs` |

## Coverage against S4 · HTTP-01–10

| Sample | Covered | Notes |
|---|---|---|
| HTTP-01 `/api/terminal` | ✅ full | GET only; `origin=server`; bad Origin / cross-site hint → 403 |
| HTTP-02 `/api/state` | ✅ ordinary server | all 8 documented keys, `schemaVersion=1`, HEAD no body; `desktopEditor` absent |
| HTTP-03 `/api/session-state` | ⚠️ closed state only | provider-absent surface; **provider-present is NOT covered** |
| HTTP-04 `/api/change` | ✅ full | receipt fields, vocabularies, field validation, replay 409, stale-base retention |
| HTTP-05 `/api/resolve` | ✅ full | slot rules, target mismatch, already-resolved, identical resend |
| HTTP-06 `/api/sync` | ⚠️ disabled only | inactive router → 404; **enabled sync handler NOT covered** |
| HTTP-07 `/api/session` | ⚠️ 503 path only | all 6 actions refused with no provider; action success NOT covered |
| HTTP-08 authority | ✅ full | peer destruction, Host 400/421, default-port rule, origin-form targets |
| HTTP-09 same-origin gate | ✅ full | 403 cases write nothing; parse failure and 415 kept distinct |
| HTTP-10 errors | ✅ full | 404 / 405+Allow / `{error}` shape / base security headers |

**Not covered, deliberately** (out of scope per dispatch): desktop (`desktopCheck`)
and managed-editor modes, enabled device sync, any real session/terminal provider,
replica import, multi-process store exclusivity, and anything requiring a listener.
`desktopEditor`/managed differences are asserted only by their *absence* on an
ordinary server.

## B07 acceptance checks

- **B07-CH** — ordinary + session-unconnected + sync-disabled characterized.
  Desktop/managed modes not sampled. Mismatches recorded below rather than smoothed.
- **B07-N** ✅ one valid task change + identical retry → **1 record, same slot,
  same digest, `duplicate: true`**, no new slot.
- **B07-B** ✅ genuinely different outcomes: same `changeId` with different content
  → **409, nothing written**; different `changeId` with a stale base → **200 with
  the change retained as an unresolved conflict**.
- **B07-X** ✅ bad Host / Origin / change header / method each produce the S4
  refusal status with an **unchanged slot count**.
- **B07-R** ✅ a committed change whose response is lost is recovered by replaying
  the same `changeId` (original slot returned, `duplicate: true`, no extra slot).
  Also verified with a response socket that throws `EPIPE` on write/end: the
  published change survives and stays recoverable by id.

## Source-vs-measured mismatches (both sides kept)

1. **`slots` is a count, not a list.** S4 names `slots` among `/api/state` keys
   without a type; `store.mjs:990` returns `slots: state.next - 1`, a number.
   Measured value asserted. My first draft assumed an array and failed — recorded
   rather than quietly corrected.
2. **A note's `tags` is a single-line string**, not an array
   (`store-api.mjs:160` `requireLine`). The plural name invites the wrong reading.
3. **`/api/resolve` `base` is the head record's CURRENT revision**, not the base
   the conflicting change carried. A stale value yields
   `409 resolution revision changed` (`store-api.mjs:391-396`).
4. **Validation order**: body *shape* is checked before the slot *target* is
   matched, so a mismatched `kind` with a wrongly-shaped body answers
   `400 body.body is required`, not 409. Both paths asserted separately.
5. **Sync disabled is 404, not 405**, even for POST — the route is conditional on
   `context.sync`, so the path simply does not exist. Matches S4's "unregistered
   path" wording; worth stating because a 405 would be the naive expectation.

No mismatch here is a defect claim: each is the measured contract of the current
source, recorded so a later change cannot silently alter it.

## Status

Characterization only — **no implementation modified, no Red raised against the
product**, no release acceptance claimed. Snyk: external uploads unauthorized →
**scan blocked pending an allowed offline scanner**.
