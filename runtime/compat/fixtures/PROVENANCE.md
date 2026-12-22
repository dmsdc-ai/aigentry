# compat fixtures — provenance

`runtime/compat/run.sh <root>` needs one directory holding the packages the
seven compat suites import. This is that directory, as repository content.

**29 files, 424 KiB**, every one **byte-identical to the staged input root**
(`shasum -a 256` compared file by file: 29 of 29 identical). The shipped
`pty/` and `ptymcp/` are **withheld from this tree** (J17): the rows below
record what they were, not what is here. Every path naming them is a path into
a fixture that must be supplied from outside, or the suite is not runnable.

`run.sh` names only `hub/`, `work/` and `pty/`; two suites additionally import
`logger/dist/*` and `ptymcp/mcp-server/index.mjs` from the same root
(`surfaces.test.mjs:29,65,206`), so those two packages are part of the contract
and are included here. Without them `surfaces.test.mjs` fails
`cannot read manifest (ENOENT)` — measured.

## Where each file came from

All 29 are **captured trees, copied unchanged**. None was written by hand for
this fixture, and none was produced by a generator in the tree.

**Corrected (controller, J12).** Three of the four are published package trees;
`work/` is not. `@dmsdc-ai/aigentry` **0.1.2-dev.0 was never published** — the
registry holds 0.1.0, 0.1.1 and 0.2.0. What `work/` is, from the evidence in
the files themselves: a tree whose own `package.json` declares name
`@dmsdc-ai/aigentry` and version `0.1.2-dev.0`, with the pre-`lib/` layout
(`modules/`, `apps/`, `tests/`, no `lib/`) and four dependencies where 0.2.0
declares five. It is a **development build of the same package between 0.1.1 and
0.2.0**, captured from a working tree rather than from the registry; the suites
keep it because they compare that layout against the published 0.2.0 one in
`hub/`. Nothing downstream of this fixture asserts that it was published.

| directory | files | package identity, as its own `package.json` states it | what shows the capture |
| --- | --- | --- | --- |
| `hub/` | 8 | `@dmsdc-ai/aigentry` **0.2.0** | the published CLI layout (`bin/aigentry.js`, `lib/{registry,resolve,telepty,commands,context,orchestrator}.js`) with the package's own `repository` field |
| `work/` | 11 | `@dmsdc-ai/aigentry` **0.1.2-dev.0** — *not a published version*; a captured development build (see the correction above) | an earlier dev build of the same package, kept on purpose: the suites compare the two layouts |
| `pty/` | **withheld** | `@dmsdc-ai/aigentry-telepty` **0.11.4** | described here for the record only: the tree is not in this directory (J17). See `NOTICE.md`. |
| `ptymcp/` | **withheld** | `@dmsdc-ai/aigentry-telepty` **0.11.4** | described here for the record only: the tree is not in this directory (J17). See `NOTICE.md`. |
| `logger/` | 5 | `@dmsdc-ai/aigentry-logger` **0.2.0** | a built `dist/` (`index.js`, `query.js`, `since.js`, `paths.js`) |

The evidence that each is the stated version and not an edit is the version
string in its own `package.json` together with the byte-identity above; the
suites then assert behaviour against those bytes, so any edit here changes a
result rather than passing silently.

## Public-repository scan

Every file was searched for home paths, user or machine names, email
addresses, addresses outside loopback and reserved example names, tokens,
session or device ids of a real installation, and message text from a real
conversation. **Two findings, both benign, values masked:**

| class | value (masked) | where | decision |
| --- | --- | --- | --- |
| address | `htt**********ort` (`http://host:port`) | `ptymcp/mcp-server/index.mjs` | a placeholder in a usage string, not an address |
| address | `htt************com` (the project's own `github.com/dmsdc-ai/…` repository URLs) | the four `package.json` files | the project's own public repository |

**Nothing real was found, so nothing was replaced.** Counts before and after
are therefore the same: `run.sh` over its seven suites **233 of 233**, and the
whole `runtime/compat/` directory (eleven test files, the four nested suites
included) **304 of 304**. There are no literal tokens: `TELEPTY_AUTH_TOKEN` and
`~/.telepty/config.json` appear only as the *names* of where a token would come
from. The one Hangul string is a source comment (`pty/src/bin-ownership.js:15`),
not conversation text. No absolute path names a real home: the absolute paths
present are API routes, `/bin/ps`, `/bin/launchctl`, `/bin/systemctl`,
`/etc/systemd/system/telepty.service` and temp-directory constants.

## What is not portable

* **`run.sh` is POSIX `sh`** (`set -eu`, `exec`, `$(cd … && pwd)`, a `*.test.mjs`
  glob). It cannot run on Windows `cmd`/PowerShell without a shell; a Windows
  runner needs the equivalent four variables set and `node --test` invoked
  directly.
* **macOS-specific content inside the fixtures**: `hub/lib/registry.js:27` pins
  `platforms: [{ os: 'darwin', cpu: 'arm64' }]`; `work/modules/recovery/backup.mjs:168`
  special-cases `/private/tmp` and `/private/var/tmp`, which exist on macOS
  only; `pty/package.json` and `ptymcp/package.json` carry a
  `build:authority-darwin` script. `pty/src/bin-ownership.js` takes `platform`
  as a seam and branches on `process.platform`, so it is exercised, not assumed.
* **Path separator**: the fixtures join with `'/'` in several places
  (`pty/src/bin-ownership.js`, `work/modules/tasks/store.mjs`,
  `work/modules/recovery/backup.mjs`, two `work/tests/*`), so a Windows result
  would differ even where nothing else does.
* **Case-insensitive disk**: nothing in these files asserts case folding, and no
  two files here differ only by case — so the tree itself is safe to check out
  on a case-insensitive disk. That is a property of this directory, not of the
  suites.
* **Clock**: `logger/dist/{query,since,paths}.js` take `now` as an injectable
  parameter (`now = new Date()`), while `pty/src/routes/coordination.js` calls
  `new Date().toISOString()` directly, so anything asserting its timestamps is
  wall-clock dependent.
* **Locale**: no `toLocaleString`, `Intl` or `TZ` use anywhere in the 29 files.

## Added in J13: two more roots, so eleven of twelve suites run from here alone

| directory | files | package identity, as its own `package.json` states it | what shows the capture |
| --- | --- | --- | --- |
| `http-source/` | 16 | `@dmsdc-ai/aigentry` **0.1.2-dev.0** — the same captured development build as `work/`, not a published version | only the three subtrees `http/handler.test.mjs` names (`apps/server`, `modules/tasks`, `modules/terminals`) plus the root `package.json` and `shared/`; copied unchanged from the staged `in/http-source`, no file written or generated |
| `sdk/` | 90 | two consumer projects (`projects/p1`, `projects/p2`, four first-party files) over `node_modules/@dmsdc-ai/aigentry-ssot` 1.0.0 and `@dmsdc-ai/aigentry-logger` 0.2.0 | both packages carry their own MIT `LICENSE`; the projects exist only to anchor module resolution in two different places, which is what `sdk/exports.test.mjs` measures |

`sdk/` is the staged `out/sdkfix` **with its third-party tree removed**: measured,
the two SDK suites are 18/18 with only `projects/` and
`node_modules/@dmsdc-ai/`, so `ajv`, `ajv-formats`, `fast-deep-equal`,
`fast-uri`, `json-schema-traverse` and `require-from-string` (≈2.9 MB) are not
redistributed. Nothing was fetched to build either root.

The third root, `AIGENTRY_STDIO_FIXTURE`, is deliberately absent — see
`NOTICE.md`.
