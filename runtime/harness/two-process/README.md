# The two-process exchange harness

**This is a PROTOCOL TEST. It is never a device test.** Two processes of one
build on one machine prove nothing about a second machine's clock, filesystem,
OS or durability. Nothing measured here may be reported as evidence about a
real second device. It is test support for `runtime/journeys/` and no product
file may import it.

## The labelling contract

1. Every result carries `kind: "protocol-substitute"` and
   `proves_device: false`. `label()` in `exchange.mjs` is the one place that
   puts them there, and it applies them last.
2. **A result that has lost either field is refused, not corrected.** Every
   answer from a child process passes through `report()` in `peer.mjs`.
3. `labelled()` in `runtime/journeys/_twoproc.mjs` fails a case whose result
   has lost either field.
4. **E2E08 step 5 stays `not reachable`.** Only its device half is open, and
   this harness cannot supply it.

## What it is

- `exchange.mjs` — the transport directory: place, list, acknowledge, arm a
  cut, and a fingerprint of every byte it holds, so a case can assert **zero**
  additional writes. All state is in files.
- `peer.mjs` — one side, with its own store root, `HOME` and journal root.
  **Every operation runs in a fresh child process of `peer.mjs`**, so no answer
  can come from memory.

A cut is one of `before_send`, `after_receipt` and `before_confirm`. The armed
point is a file in the transport directory, so the next process sees it.

A sender that finds another process still writing the same record answers
`waiting-contended`: it lost a race, wrote nothing and has not failed. A writer
that died halfway leaves the same trace, so the answer can persist; it is never
reported as sent, and `poll` raises on that file.

Every name lives in `PROVISIONAL` in `exchange.mjs`.
`runtime/tests/writer_exclusivity.rs` reads three of them from that file, so
change them in both places or not at all.

It holds only the operations the journey cases call. Add one together with the
case that needs it.

## What it does not prove

No clock, filesystem or OS divergence, no re-pairing of a device identity, no
real partition, reordering or duplication, and nothing about a second machine's
durability. The writer lease is not reached from here either: no engine op
exposes it.
