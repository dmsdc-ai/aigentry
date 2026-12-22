# NOTICE — redistributed bytes under `runtime/compat/fixtures/`

Every byte here is a **captured copy of a package tree**, redistributed inside
this repository so the compat suites run offline from this directory alone.
Nothing here is written by hand and nothing is generated. Companion to
`PROVENANCE.md`, which says where each tree came from; this file says under what
licence it may sit in the repository.

Five trees are present. `pty/` and `ptymcp/` are **withheld**: they are not in
this directory and not in the MANIFEST, because neither root carries a LICENSE
text and the decision to publish them is the user's and still open. A suite that
needs them is *not runnable from the public tree: fixture withheld* — never
skipped in silence, never counted as a pass.

The five present trees are **MIT**, each by its own `package.json` `license`
field, and all name the same copyright holder as this repository (`aigentry`).
No copyleft, no third-party licence of any other kind, nothing proprietary.

| tree | files | package, version | licence | LICENSE text present |
| --- | --- | --- | --- | --- |
| `hub/` | 9 | `@dmsdc-ai/aigentry` 0.2.0 | MIT | **yes** (J15) |
| `work/` | 11 | `@dmsdc-ai/aigentry` 0.1.2-dev.0 (**never published**; see `PROVENANCE.md`) | MIT | **yes** (J15, see caveat) |
| `pty/` | — | `@dmsdc-ai/aigentry-telepty` 0.11.4 | MIT | **withheld — not in this tree (J17)** |
| `ptymcp/` | — | `@dmsdc-ai/aigentry-telepty` 0.11.4 | MIT | **withheld — not in this tree (J17)** |
| `logger/` | 5 | `@dmsdc-ai/aigentry-logger` 0.2.0 | MIT | no |
| `http-source/` | 17 | `@dmsdc-ai/aigentry` 0.1.2-dev.0, first-party product sources only | MIT | **yes** (J15, see caveat) |
| `sdk/` | 90 | two sibling packages, below | MIT | **yes**, both |

`sdk/` holds two consumer projects of four first-party files plus two
sibling-repo packages, each shipping its own MIT `LICENSE`:

| path | package, version | licence file |
| --- | --- | --- |
| `sdk/node_modules/@dmsdc-ai/aigentry-ssot` | `@dmsdc-ai/aigentry-ssot` 1.0.0 | `LICENSE`, MIT, © 2026 aigentry |
| `sdk/node_modules/@dmsdc-ai/aigentry-logger` | `@dmsdc-ai/aigentry-logger` 0.2.0 | `LICENSE`, MIT, © 2026 aigentry |

## What is missing, and what to do about it

**J15 decision: four of the six are now carried, byte-identical from a staged
original. Two are blocked and are named below — nothing was retyped, no generic
text was written, and no byte was fetched.**

| tree | package, version | `LICENSE` | copied byte-identical from | sha256 |
| --- | --- | --- | --- | --- |
| `logger/` | `@dmsdc-ai/aigentry-logger` 0.2.0 | **yes** | `fixtures/sdk/node_modules/@dmsdc-ai/aigentry-logger/LICENSE` — the same package at the same version | `ab9077b9…fffa634e` |
| `hub/` | `@dmsdc-ai/aigentry` 0.2.0 | **yes** | `../in/cand2/LICENSE` — this repository at the same version, 0.2.0 | `b0d458a7…0a6e2328` |
| `work/` | `@dmsdc-ai/aigentry` 0.1.2-dev.0 | **yes**, with a caveat | `../in/cand2/LICENSE` | `b0d458a7…0a6e2328` |
| `http-source/` | `@dmsdc-ai/aigentry` 0.1.2-dev.0 | **yes**, same caveat | `../in/cand2/LICENSE` | `b0d458a7…0a6e2328` |
| `pty/` | `@dmsdc-ai/aigentry-telepty` 0.11.4 | **withheld** | — | — |
| `ptymcp/` | `@dmsdc-ai/aigentry-telepty` 0.11.4 | **withheld** | — | — |

**The caveat on `work/` and `http-source/`.** The tree they were captured from
is a 0.1.2-dev.0 development build, which is not itself staged. What is staged
is the same repository at three other points — `../in/cand1`, `../in/cand2` and
`../in/origin-main-91295df` — and all three carry a **byte-identical** `LICENSE`
(`b0d458a7…`). The text is therefore the same across every staged version of
this project, which is the evidence for using it here; it is still a copy from a
neighbouring version, not from the captured build, and that is recorded rather
than hidden.

**The two that are withheld (removed from this tree in J17): `pty/` and `ptymcp/`.** Both are
`@dmsdc-ai/aigentry-telepty` 0.11.4. That exact package and version **is**
staged, as `../in/stdio` (2967 files, the installed root), and it carries **no
`LICENSE` file at its own root** — only its dependencies do, under
`node_modules/`. So there is no original to copy from and nothing is invented.

Resume condition for those two: a capture of `@dmsdc-ai/aigentry-telepty`
0.11.4 that includes its `LICENSE`, or a controller note recording that the
repository's top-level `LICENSE` covers them. **Until then these two trees are
not pushed**, per the dispatch's rule that no byte goes out without its own
licence text.

## The third root that is NOT here

`AIGENTRY_STDIO_FIXTURE` is **not packaged**, deliberately. `stdio/mcp-stdio`
needs a telepty 0.11.4 root *with its dependencies installed*: both
`<root>/mcp-server/index.mjs` **and**
`<root>/node_modules/@modelcontextprotocol/sdk`. The staged root I measured
against is `../in/stdio`: **2967 files, 20 MB**, of which 20 072 KB is
`node_modules` — around a hundred third-party packages
(`@modelcontextprotocol/sdk`, `@hono/*`, `ajv`, `pkce-challenge`,
`body-parser`, `accepts`, …), each with its own licence.

Redistributing that is a size and licensing decision, not a test decision, so
this item is stopped as the dispatch directs. Nothing was fetched: the bytes are
already in the staged inputs, and `in/stdio/node_modules/*/LICENSE` carries
their terms. To package it, the controller needs to decide (1) whether a 20 MB
vendored dependency tree belongs in the repository at all, and (2) whether every
one of those licences is acceptable to redistribute. The full
package/version/licence inventory can be produced from the staged copy on
request.

**Measured consequence of leaving it out:** eleven of the twelve compat suites
run from `fixtures/` alone — **309 cases, 308 pass, 1 fail**, the one failure
being `stdio/mcp-stdio` itself. With the root supplied from the staged input:
**317 cases, 317 pass, 0 fail**.

`ptymcp/` is not a substitute: it carries the server entry but **no
`node_modules`**, so the child never starts and every case times out rather than
saying what is wrong. `compat/mcp/run-mcp.sh` refuses that root outright
(exit 3: `missing dependency: … @modelcontextprotocol/sdk not installed ->
telepty-comparison cases are BLOCKED, not failing`), which is the correct
behaviour and is why `run.mjs` does not point at it either.
