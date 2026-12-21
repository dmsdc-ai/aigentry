# `aigentry runtime` — the opt-in local engine route

One CLI route onto the local offline Rust engine, added by task 1384 on top of
the existing CLI. Every other verb, its output and its exit code are unchanged,
and so are the CLI, MCP, SDK and HTTP semantics around them.

```
aigentry runtime <op> --sha256 <hex>   < one-json-payload
aigentry runtime --help
```

It is **not** in `aigentry help`. The route is opt-in and local-only: whoever
opted in reads `runtime --help`, which needs no engine and touches no disk.

## Shape

| | |
|---|---|
| stdin | exactly ONE UTF-8 JSON **payload** — never a wire envelope |
| stdout | the raw `result` JSON of the single terminal, plus one newline |
| stderr | one framed line on a payload or failure code — `"  aigentry runtime: <code>\n"`; **two** lines on a usage error; nothing on success and nothing on cancellation |
| exit | `0` result · `1` engine or runtime failure · `2` usage or malformed input |

The caller does not write `version`, `id` or `op`: the route builds the version-1
envelope itself and prints only the result from the envelope it gets back. An
envelope a caller does send on stdin is just the payload the engine then judges.

```console
$ echo '{"tasks":[{"id":"t1","status":"pending","deps":[]}]}' \
    | aigentry runtime ready --sha256 "$(shasum -a 256 runtime/target/release/aigentry-runtime | cut -d' ' -f1)"
{"kind":"ready","ready":["t1"]}
```

## Ops

`ready` `handoff-next` `diagnose` `context` `audit` `precheck` `events-query`
`provider-result` `session-check`

That allowlist is the route, not the engine's table: an op the engine serves but
this list omits (`echo`, `snapshot`, `receipt`) is a usage error, exit 2.

### `events-query` (C10)

A read-only query over event files **the caller supplies in the payload**. No
directory is listed, no log file is discovered and nothing is read from disk by
this route or by the engine's handler — stdin is the only source.

```console
$ echo '{"files":[{"emitter":"alpha","date":"2026-01-01","content":"…ndjson…"}],
         "jqFilter":".payload.id"}' \
    | aigentry runtime events-query --sha256 "$ENGINE_SHA256"
{"rows":["t1","t2"],"matched":2,"scanned":3}
```

`scanned` counts non-blank lines read: a malformed non-blank line is scanned and
then skipped, while blank and whitespace-only lines are not events at all. Only
the exact name `events-query` routes here; `events`, `events_query` and `query`
are not on the allowlist and never leave the CLI (exit 2).

Engine-side refusals are relayed as-is — a stable token on stderr and exit 1,
never an empty result a caller could misread as "no matches":
`unsupported_option_since`, `unsupported_option_until`, `unknown_option`,
`jq_filter_must_start_with_dot` and the payload shape errors. A filter that is
not accepted is refused whether or not anything matched — the acceptance suite
requires that unconditionally, since a clean empty result is exactly what a
caller would misread as "no matches". The semantics of the op itself, including
its `limit: 0` off-by-one, belong to `runtime/src/events.rs` and are documented
there, not here.

### `provider-result` (C05)

An **evidence check**. The caller supplies frames it already observed; the route
says what they support. It runs no provider, makes no AI call, authenticates
nothing, holds no credential, starts no daemon and retries nothing — and it
cannot, because the payload carries no prompt and this route has no transport.
The answer is advisory: it is never an authorisation and never a claim that the
work completed.

Payload — exactly these four keys, all identifiers nonempty bounded strings:

    { "task": "…", "attempt": "…", "provider": "…", "events": [ … ] }

`events` is the observed order. Each frame is strict — the keys its kind allows
and no others — and **no frame carries a prompt or any text**:

| frame | keys |
|---|---|
| `ack` | `receipt` |
| `chunk` | `receipt`, `index` (safe integer; first is `0`, then exactly one more) |
| `terminal` | `task`, `attempt`, `receipt` — its *own*, so a mismatch can be seen |
| `exit` | `code` (safe integer) |
| `disconnected` | — |
| `rejected` | `reason`: `not_installed` `not_authenticated` `quota_exhausted` `timed_out` `unparseable` |

Answers, and nothing else:

| answer | when |
|---|---|
| `{"status":"terminal_observed"}` | one validated terminal, under the acknowledged receipt, naming this attempt |
| `{"status":"unknown","reason":…}` | `no_acknowledgement` · `receipt_mismatch` · `chunk_order_broken` · `attempt_mismatch` · `duplicate_terminal` · `frame_after_terminal` · `no_terminal` · `disconnected_before_terminal` |
| `{"status":"rejected","reason":…}` | a structured provider refusal, `not_authenticated` included |

`ack` followed by `exit 0` is `no_terminal`: a clean exit is not an answer. No
frame at all plus `exit 0` is `no_acknowledgement`. The judgement is the engine's
production reducer in `runtime/src/provider.rs` — this route reuses it rather
than restating any transition, and it neither renumbers indices nor invents the
events a payload left out.

Anything malformed, any extra field, an empty or oversized identifier, an
unknown frame kind or an unknown rejection reason is refused with one static
token, `invalid_provider_evidence` (exit 1), with no part of the payload echoed.

### `session-check` (D02–D04)

The same idea for session evidence: strictly `{action, expected, observed}`,
where `action` is `create` `deliver` `submit` `read` `detach` `stop`, `expected`
names the six target fields (`task`, `attempt`, `host`, `machine`,
`session_id`, `generation`) and `observed` is those six plus `protected` and a
`ready` of `ready`/`not_ready`/`unknown` — **or `null`**. `generation` is a
positive safe integer; identifiers are nonempty strings.

It answers `{"status":"matched"}` when every relevant fact is exact,
`{"status":"unknown","reason":"identity_unconfirmed"}` when `observed` is
`null`, and `{"status":"refused","reason":…}` otherwise, with the reason coming
from the session client's own refusal codes. Readiness is required only for
`deliver` and `submit`. Nothing here creates, delivers to, submits to, reads,
detaches or stops anything: naming `create` or `stop` as the action asserts only
what was *observed*, never that it happened. Malformed input is refused with
`invalid_session_evidence`.

Both routes are **advisory**. Neither reaches a live host or a provider, and an
answer from either is evidence about what was observed, never authority: a
`matched` is not permission to write, and a `terminal_observed` is not a claim
that the work completed, that anybody authenticated or that a grant exists.

### Trying them

Nothing is installed and nothing is fetched. The engine is the package-local
build at the one fixed path — `runtime/target/release/aigentry-runtime`, which
the route resolves itself — and the digest is computed from that file, by you,
and passed in. Run from the package root, `sh`-compatible:

```sh
ENGINE=runtime/target/release/aigentry-runtime
ENGINE_SHA256=$(shasum -a 256 "$ENGINE" | cut -d' ' -f1)   # or: sha256sum
```

`aigentry` below is the published entry point; from a checkout it is
`node bin/aigentry.js`, which is how every line here was actually run.

`--sha256` is an integrity check on that local artifact, never authority, and it
is the caller's own reading of the bytes — not something the route reports back
to be believed.

```sh
printf '%s' '{"task":"T-1","attempt":"A-1","provider":"dummy","events":[
  {"kind":"ack","receipt":"R-1"},
  {"kind":"terminal","task":"T-1","attempt":"A-1","receipt":"R-1"}]}' \
| aigentry runtime provider-result --sha256 "$ENGINE_SHA256"
{"status":"terminal_observed"}
```

Acknowledged, then a clean exit and no terminal — a `0` is not an answer:

```sh
printf '%s' '{"task":"T-1","attempt":"A-1","provider":"dummy","events":[
  {"kind":"ack","receipt":"R-1"},{"kind":"exit","code":0}]}' \
| aigentry runtime provider-result --sha256 "$ENGINE_SHA256"
{"reason":"no_terminal","status":"unknown"}
```

Session evidence, with `expected` reused by the shell:

```sh
EXPECTED='{"task":"T-1","attempt":"A-1","host":"box-a",
  "machine":"m1","session_id":"s1","generation":3}'

printf '%s' "{\"action\":\"read\",\"expected\":$EXPECTED,\"observed\":
  {\"task\":\"T-1\",\"attempt\":\"A-1\",\"host\":\"box-a\",\"machine\":\"m1\",
   \"session_id\":\"s1\",\"generation\":3,\"protected\":false,\"ready\":\"ready\"}}" \
| aigentry runtime session-check --sha256 "$ENGINE_SHA256"
{"status":"matched"}
```

No record came back, so the identity — and with it the protection state — was
never confirmed. Not a match, not a refusal:

```sh
printf '%s' "{\"action\":\"deliver\",\"expected\":$EXPECTED,\"observed\":null}" \
| aigentry runtime session-check --sha256 "$ENGINE_SHA256"
{"reason":"identity_unconfirmed","status":"unknown"}
```

The name survived a restart but the session behind it did not, and the action
asked about was `stop`:

```sh
printf '%s' "{\"action\":\"stop\",\"expected\":$EXPECTED,\"observed\":
  {\"task\":\"T-1\",\"attempt\":\"A-1\",\"host\":\"box-a\",\"machine\":\"m1\",
   \"session_id\":\"s1\",\"generation\":4,\"protected\":false,\"ready\":\"ready\"}}" \
| aigentry runtime session-check --sha256 "$ENGINE_SHA256"
{"reason":"generation_mismatch","status":"refused"}
```

A refusal is the category word and the exit code, framed as above, with nothing
of the payload in it. An extra `prompt` field, an `expected` missing its six
fields, and a digest that is not the engine's bytes:

```sh
printf '%s' '{"task":"T-1","attempt":"A-1","provider":"dummy",
  "events":[{"kind":"ack","receipt":"R-1"}],"prompt":"x"}' \
| aigentry runtime provider-result --sha256 "$ENGINE_SHA256"
  aigentry runtime: invalid_provider_evidence        # exit 1

printf '%s' '{"action":"read","expected":{},"observed":null}' \
| aigentry runtime session-check --sha256 "$ENGINE_SHA256"
  aigentry runtime: invalid_session_evidence         # exit 1

printf '%s' '{"task":"T-1","attempt":"A-1","provider":"dummy","events":[]}' \
| aigentry runtime provider-result \
    --sha256 0000000000000000000000000000000000000000000000000000000000000000
  aigentry runtime: digest_mismatch                  # exit 1
```

Every line above was produced by running these commands against the engine at
that fixed path; the first three refusal lines are on stderr, and stdout was
empty for all three.

## The engine

The path is fixed and package-local:

```
<package>/runtime/target/release/aigentry-runtime      (.exe on Windows)
```

* **No override exists.** Not an argv flag, not an environment variable, not a
  PATH lookup. `AIGENTRY_RUNTIME_BIN` is read by the *test* suites so they can
  copy a locally built engine into a scratch package; the CLI never reads it.
* **`--sha256 <hex>` is mandatory** — 64 lowercase hex characters. It is an
  integrity check on bytes you built locally, never authority: it says the file
  has not changed under you, not that the file is trustworthy.
* **No symlink** is accepted anywhere on the subpath from the package root down
  to the engine; a link would mean the bytes about to run are not this
  package's. A TOCTOU race on that directory remains out of scope, as
  `adapter/runtime.mjs` already states.
* Nothing is downloaded, built or installed, no shell runs, and the engine is
  never started for `--help` or for any usage error.

## What it refuses

Both usage errors and input errors exit **2**, but they are two different
things. A **usage** error is settled from argv alone, *before* stdin is touched,
so a mistyped command exits instead of hanging on a payload that is not coming;
it prints two lines, the second pointing at `--help`. An **input** (payload)
error can only be decided once stdin has been read or has timed out, and it
prints a single line with no `--help` pointer — by then the command was
well-formed and the help text would be beside the point. Stdin itself is
bounded and strictly decoded. The last three codes in the table below are
neither: `engine_unavailable`, `digest_mismatch` and `stdio_unsettled` are
engine-side failures and exit **1**.

| stderr code | meaning |
|---|---|
| `payload_required` | stdin held no JSON value |
| `payload_not_one_json_value` | truncated, two values, or a JSON-lines stream |
| `payload_not_utf8` | bytes that are not valid UTF-8 (never repaired silently) |
| `payload_too_large` | over the 1 MiB input bound |
| `payload_deadline` | stdin stayed open past the deadline without a payload |
| `unrepresentable_number` | see below |
| `engine_unavailable` | missing engine, or a symlink on the subpath |
| `digest_mismatch` | the engine's bytes are not the declared digest |
| `stdio_unsettled` | the child was reaped with its output pipes still open (exit 1 — see below) |
| `invalid_provider_evidence` | `provider-result` was given a malformed payload (exit 1, no echo) |
| `invalid_session_evidence` | `session-check` was given a malformed payload (exit 1, no echo) |

### Detached stdio (B06)

A child can be reaped while something else — a grandchild that inherited the
pipe — still holds its stdout open. The runner then stops waiting and reports
the exit status it already has, so `stdout`/`stderr` hold only whatever had
arrived and may be a **short read**. `runRuntime` marks that case with
`stdioDetached: true` (`runtime/adapter/runtime.mjs`); a clean EOF on every pipe
reports `stdioDetached: false`.

`requestBatch` **throws** `stdio_unsettled` on that mark, and does so *before a
single line is parsed* (`runtime/adapter/client.mjs`). The whole batch is
unresolved: not `no_result`, which would blame the engine, and not a partial
success for the frames that did arrive. A terminal that looks complete is not
trusted either — frames after it may have been discarded — and nothing is
re-sent or replayed, because one unknown outcome stays unknown. Since no line is
parsed, no byte of the child's output can reach the caller through this path.

On the `aigentry runtime` route that surfaces as **exit 1, nothing on stdout**,
and exactly one framed stderr line, `"  aigentry runtime: stdio_unsettled\n"` —
no message text, no path, no payload, no engine output beyond that. "Alone"
means *no further detail accompanies the code*, not that the code is written
bare: see the stderr framing below.

**Direct `runRuntime` callers must inspect `stdioDetached` themselves** before
trusting the bytes. The runner does not throw on it: it reports the observation
faithfully, and treating a short read as a definite result is then the caller's
error, not something the runner can prevent.

The settlement grace between the reap and the detach is an **implementation
detail, not an SLA**: it is internal, no caller can set it, nothing may depend on
its value, and it may change with no notice. What is contractual is only the
distinction — complete read, or marked as detached.

### Numbers

The request frame is encoded by the unchanged `encodeFrame`, i.e. through
`JSON.stringify`. An integer literal wider than a double would therefore reach
the engine **rounded**, and `1e400` would reach it as `null`. Neither is allowed
to happen quietly: such a payload is refused (`unrepresentable_number`, exit 2).
An integer that is exactly representable is checked in `BigInt` and still
accepted. A fractional or exponent literal is accepted as the double it denotes
— that decimal-to-binary mapping is inherent to JSON, not introduced here.

On the way back, the engine's own `result` bytes are printed verbatim: never
re-parsed and never re-serialised, so a number it wrote exactly is printed
exactly.

### Privacy of failures

A failure is a category word and an exit code. No filesystem path, no payload
content and no engine stderr is ever printed.

### Stderr framing

The code is written framed, not bare. Exact literals, from
`runtime/adapter/cli.mjs`:

| path | exit | literal written to stderr |
|---|---|---|
| usage — argv alone, before stdin | 2 | `"  ${prefix} runtime: ${code}\n  Run: ${prefix} runtime --help\n"` — **two** lines, one `write` call, prefix honoured |
| payload — after stdin is read or times out | 2 | `"  aigentry runtime: ${code}\n"` — **one** line, no `--help` pointer |
| failure — engine, digest, or an unresolved batch | 1 | `"  aigentry runtime: ${code}\n"` — **one** line |
| cancellation — `SIGINT`/`SIGTERM` | 130 | **nothing**: the interrupt returns before anything is reported |
| success | 0 | nothing |

So every reported line begins with **two spaces** and ends with **one
newline**, and the single-line forms carry the program-and-verb label
`aigentry runtime: `. A matcher should look
for the code as a substring (`/stdio_unsettled/`), not for whole-line equality
with the bare word.

Two details worth knowing before relying on this. The single-line writer
(`report`) hardcodes `aigentry`, so a caller that passes a different `prefix`
still sees `aigentry runtime:` on a payload or failure line, while the two-line
usage path does honour the prefix — the two disagree, and note that **exit 2
reaches stderr through both** of them depending on when the error was decided.
And the framing itself — the two spaces,
the label, the `Run:` second line — is presentational: it is what the code
writes today, pinned only where a test asserts it, and the stable contract is
the code word and the exit status.

## Bounds and cancellation

One request, one child, one terminal, **no retry**: an unknown outcome stays
unknown rather than being re-sent to a second engine.

Per-call bounds are internal and provisional — no caller can set them, nothing
depends on their exact value, and they may change with no notice: 1 MiB of
stdin, an 8 MiB output budget (orders of magnitude over any allowlisted answer),
a 30 s child deadline, and a **120 s stdin deadline**. Every allowlisted op is a
pure in-memory judgement with no I/O of its own, so a call still running after
the child deadline is stuck, not slow; these bound the wait and promise nothing
about speed.

The stdin deadline exists because the wait was otherwise unbounded: a caller
that opens the pipe and never writes leaves the process waiting for a payload
that is not coming, with no engine started and no signal on the way to end it.
Expiry is `payload_deadline`, exit 2 — an input problem, never a failed run. It
is **not** settable: there is no flag and no environment variable for it. The
acceptance suite shortens it through an in-process parameter of
`runRuntimeVerb` that the published entry point never passes.

`Ctrl-C` (or `SIGTERM`) aborts the payload read and the child together, and the
process exits **`130`** with nothing printed on stdout. That holds at every
point, which took an explicit fix: the unchanged runner does not *throw* on
cancellation — it kills and reaps the child, then returns normally — and
`requestBatch` does not pass its `canceled` flag on, so an interrupt landing
after the spawn used to arrive as an ordinary settlement and be reported as
`no_result`/exit 1, or, if a terminal had just been written, as a clean exit 0
for a run the operator stopped. The route now decides the interrupt *before* it
looks at the settlement, so a cancellation is never reported as a failure and
never as a late success. The child is reaped by the runner even when it ignores
`SIGTERM` (escalated to `SIGKILL`), so no engine is orphaned.

## Tests

`runtime/acceptance/cli.test.mjs` drives the real CLI as a child process —
argv, stdin, stdout, stderr and exit codes only, no injected runner. It copies
`AIGENTRY_RUNTIME_BIN` (default: the package-local engine) into a scratch
package per test, so no test mutates this tree. `AIGENTRY_RUNTIME_BIN` is read
by the tests alone; the CLI never reads it. The file it names may be called
anything: it is always staged under the one name the route looks for, so a
specific build can be put under test without renaming it.

The detached-stdio behaviour above is covered by two further files.
`runtime/acceptance/pipe-settlement.test.mjs` pins the runner's side — a clean
EOF reported as a complete read, a detached settlement marked with its raw bytes
and exit status preserved, and a real grandchild holding stdout so a payload
larger than the pipe buffer really is short and really is marked.
`runtime/acceptance/stdio-unsettled.test.mjs` pins the refusal: an apparently
complete terminal, an incomplete batch, malformed bytes and no output at all all
raise `stdio_unsettled` rather than any parse-dependent code, while the controls
show a clean EOF still settling normally and a missing terminal on a clean EOF
still being `no_result`. Its last two cases run the real CLI against a dummy
engine that leaves a grandchild holding the pipe — exit 1, empty stdout, terse
stderr — and against the same engine without the held pipe, exit 0 with the
result printed.

The interrupt cases stage a small deterministic executable at the one fixed
engine path and wait for a marker file it writes, so "after the spawn" is a fact
rather than a sleep: one stand-in writes nothing, the other writes a valid
terminal first, and both ignore `SIGTERM` so the escalation and the reap are
exercised too. Nothing about the route is stubbed — the CLI validates, spawns
and reaps them exactly as it does the real engine.

```console
$ AIGENTRY_RUNTIME_BIN=$PWD/runtime/target/release/aigentry-runtime \
    node --test runtime/acceptance/cli.test.mjs
```
