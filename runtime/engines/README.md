# `runtime/engines/`

This directory is **empty by design**, and this file is what keeps it.

The release workflow assembles the built engine binaries and an `index.json`
here. None of them is committed: a directory holding no committed file does
not survive a tree copy, so without this README the directory disappears
from every tree the join hands on.

## Why the directory has to exist even when it is empty

* `package.json`'s `files` lists `runtime/engines/` and `runtime/PACKAGED`,
  because the release workflow places the engines here and `npm pack` must
  carry them. Without those entries the engines are built, digest-checked
  and then dropped by `npm pack`.
* `lib/commands.js` resolves `runtime/engines` at run time
  (`enginesDirHoldsBinary`) to tell **"nothing was packaged"** from
  **"packaged but empty"**. Both answers are needed: the second is what
  keeps `doctor` from exiting 1 in a plain checkout.

## The release contract

* **What is placed here**: the engine binaries for the published platforms
  and the `index.json` that lists them, written by the release workflow —
  not by a developer and not by a test.
* **Unsigned**: the engines carry no code signature. A digest recorded for
  one identifies **bytes**, not a publisher: it says this is the same file,
  never who made it.
* **Not committed**: nothing in this directory except this README belongs in
  version control.

This file exists for the path, not for its prose: the directory must survive
a tree copy, and a directory with no committed file does not.
