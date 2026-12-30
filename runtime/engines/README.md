# `runtime/engines/`

The release workflow places the built engines here. In the repository this directory holds
this file and nothing else; a committed engine makes the workflow refuse to run.

## What a published package holds here

| path | what it is |
| --- | --- |
| `darwin-arm64/aigentry-runtime` | macOS on Apple silicon |
| `linux-x64/aigentry-runtime` | Linux x64, glibc 2.35 or later |
| `linux-arm64/aigentry-runtime` | Linux ARM64, glibc 2.35 or later |
| `win32-x64/aigentry-runtime.exe` | Windows x64, no Visual C++ runtime needed |
| `index.json` | one entry per engine: path, SHA-256, size, build target, toolchain, build image |

`runtime/PACKAGED`, beside this directory, says that the engines were assembled. It is written
last, so a package that has it also has the manifest.

A package carries all four engines or it is not built.

## Hosts without an engine

Intel Macs, Windows on ARM, and Linux with musl have no engine in this package. Each needs a
build and an install check on its own hardware or runner before it can be added.

## What the digest means

The engines carry no publisher signature (`"signed": false`). The digest is recorded by the job
that built the file and says "this is the same file". It does not say who made it. For that,
the npm package has a provenance statement naming the repository, workflow and commit.

`modules/sync/engines-manifest.mjs` owns the format of `index.json` and is how the product finds
its engine. `tools/release/assemble-engines.mjs` writes what that module reads.
