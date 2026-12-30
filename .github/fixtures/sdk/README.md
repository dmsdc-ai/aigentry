# SDK fixture for `runtime/compat/sdk`

`exports.test.mjs` and `logger.test.mjs` import the published JavaScript packages the way a user's project does. The
packages are not in this repository. `stage.mjs` puts them into a new folder.

## Use

In CI, on Linux, macOS and Windows, Node 20.11 or later:

    node .github/fixtures/sdk/stage.mjs "$RUNNER_TEMP/aigentry-sdk"

Then run the suites with the two variables the command prints:

    AIGENTRY_SDK_FIXTURE=<root>
    AIGENTRY_SAFE_SCRATCH=<root>/scratch

On your own computer the command downloads nothing. It takes packages that are already extracted:

    node .github/fixtures/sdk/stage.mjs <new root> --from <folder>

It looks in `<folder>`, in its `node_modules` and in their scopes. These packages are checked by name and version
only and are reported as not verified. A result with them does not count as proof for the published packages.

## Layout

    <root>/scratch/                      empty, for the files the logger suite writes
    <root>/projects/p1/package.json      no dependency list, a test checks that
    <root>/projects/p1/anchor.mjs        load(spec) imports as this project
    <root>/projects/p1/node_modules/     orchestrator, logger and what the logger needs
    <root>/projects/p2/                  the same without the orchestrator

## Rules

- `pins.json` holds version, address and sha512 of every package. A different archive is refused before it is opened.
- No npm, no install script, no token, no global setting.
- The root must be new. It appears only after every package has been checked.
- No `node_modules` may be above the root, because Node would look there too.
- `notStaged` names dependencies of the orchestrator that have no pin. If an import needs one of them, the suite fails
  with its name. Add a pin then, do not add a stand-in.

## Change a version

Take `version`, `dist.integrity` and `dist.tarball` of the exact version from the registry, change `pins.json`, and
check the lists in `projects`. The helper stops if a declared dependency is in neither list.
