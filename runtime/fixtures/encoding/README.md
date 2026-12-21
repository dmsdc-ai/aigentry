# `runtime/fixtures/encoding/` — U10's hazard sample set

Synthetic, offline, and about *record content* only. Nothing here is a real
record, a real path or a real credential, and no value in `samples.json` is read
from the host.

## What `samples.json` is

One row per hazard `12-recovery.md:30` names, each carrying its **expected
identity bytes**:

| field | meaning |
| --- | --- |
| `name` | the row's handle; every assertion names this, never a value |
| `hazard` | which sentence of REC12 the row stands for |
| `source`, `kind`, `id` | the `(source, kind, id)` key the row is stored under |
| `body` | the document, keys already in sorted order |
| `canonical` | the exact JSON text the body must store as |
| `identity` | `sha256(canonical)` — the body digest the receipt must report |
| `expect` | `roundtrip` or `refused` |
| `writeOrder` | (key-order rows) the order the caller writes the keys in |
| `declaredInteger` | (big-integer rows) the exact decimal that must survive |

`canonical` and `identity` were produced with `JSON.stringify` and `node:crypto`
over bodies whose keys were **written** in sorted order — not by asking
`store.mjs`. `tests/encoding-roundtrip.test.mjs` re-derives `sha256(canonical)`
itself and compares it with `identity` before using either, so a wrong value in
this file fails the suite instead of agreeing with the implementation.

## The hazards covered (19 rows)

Korean NFC and NFD of one word; a leading, a trailing and an interior space; a
path at and just over the platform name limit (`nameLimit`, 255); two ids
differing only by letter case; an omitted field, an explicit `null` and an
empty array; an integer above and one below 2^53; two documents identical except
for key order; a body containing the slot separator `%`; a lone surrogate; an
unpaired combining mark.

## How to run it

```sh
AIGENTRY_WORK_FIXTURE=<tree containing modules/tasks/store.mjs> \
  node --test --test-reporter=tap tests/encoding-roundtrip.test.mjs
```

With no `AIGENTRY_WORK_FIXTURE` the suite reads the tree the test file sits in.
It is platform-independent: no case is unix-only, nothing is spawned, and the
only filesystem it touches is a fresh private directory under `TMPDIR` that is
removed when the suite ends.

## What it does not cover

The **two-build** round trip `REC12 step 3` asks for. That needs a
second-layout reader and a conversion execution surface — the held U3/U4 group.
This sample set is the input those units would reuse; it is not a substitute for
them.
