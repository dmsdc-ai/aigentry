# Package metadata fixture for `runtime/compat/stdio`

One case of `mcp-stdio.test.mjs`, "cached dependency versions differ from package.json declarations", reads three
package files: the one of telepty 0.11.4 and those of two installed dependencies. The recording in
`runtime/compat/fixtures/stdiorec` has no package files, and the packages are not in this repository. `stage.mjs` puts
the three files into a new folder.

This root is for that case only. It holds metadata and no code, so no server can run from it. The other eight cases keep
using the recording. Do not set `AIGENTRY_STDIO_FIXTURE` to this root.

## Use

In CI, on Linux, macOS and Windows, Node 20.11 or later:

    node .github/fixtures/stdio/stage.mjs "$RUNNER_TEMP/aigentry-stdio-metadata"

Then run the suites with the variable the command prints:

    AIGENTRY_STDIO_METADATA_FIXTURE=<root>

In CI the case fails if this variable is missing. On your own computer the command downloads nothing. It takes a telepty
root that is already installed, and reads the same three files from it:

    node .github/fixtures/stdio/stage.mjs <new root> --from <installed telepty root>

These files are checked by name and version only and are reported as not verified. A result with them does not count as
proof for the published packages.

## Layout

    <root>/package.json                                         @dmsdc-ai/aigentry-telepty
    <root>/node_modules/@modelcontextprotocol/sdk/package.json
    <root>/node_modules/zod/package.json

There is nothing else in the root: no source, no other dependency, no link.

## What a pass means

The two dependency versions are the ones found in the recorded root. They are outside the ranges telepty declares, and
that is the mismatch the case records. `pins.json` selects them, no resolver does. A pass shows that the published
package files still read as recorded. It does not show which versions an install of telepty selects, that a fresh install
works, or that a server starts or answers.

## Rules

- `pins.json` holds version, address and sha512 of every package. A different archive is refused before it is opened.
- `../sdk/archive.mjs` checks and reads the archives. It refuses links and unsafe paths.
- No npm, no install script, no token, no global setting.
- The root must be new, in a folder that exists, and outside this checkout. A link to the checkout or another spelling
  of its path does not get around this. A refusal comes before anything is written.
- The files are written to `<root>.partial-XXXXXX`, which becomes the root when all three are complete. If the command
  is killed, that folder can stay behind. It is not a root, and you can delete it.
- Do not commit, cache or upload the root. The telepty files are withheld from this repository, as
  `runtime/compat/fixtures/NOTICE.md` explains, and the packages have their own licences.
