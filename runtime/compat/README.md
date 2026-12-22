# compat/ — portable regression suite

Characterization tests for the preserved JS contracts the v6 Rust work must
keep. Offline, file-only, no service spawn, no network, no git, no real data —
every value in the suite is synthetic dummy data.

## Fixture tree

All four roots are named by environment; there are no built-in defaults and
nothing is probed from `$HOME`. One staged input root holds them all:

```
<staged-input-root>/          AIGENTRY_SURFACE_FIXTURE
├── hub/                      AIGENTRY_HUB_FIXTURE   (lib/registry.js, lib/resolve.js, …)
├── work/                     AIGENTRY_WORK_FIXTURE  (modules/tasks/store.mjs,
│                                                     modules/recovery/backup.mjs)
├── pty/      (WITHHELD)      AIGENTRY_PTY_FIXTURE   (package.json,
│                                                     src/routes/coordination.js)
├── logger/                   read by the surface cases via the surface root
├── ptymcp/   (WITHHELD)      the MCP server capture
└── *.md                      v6 feature specs read by the surface cases
```

Legacy provenance of the staged roots:

| root | pinned at |
| --- | --- |
| HUB | git SHA `6f53be1f27774f49a2a1980d7802b9fb79a13b26` |
| PTY | v0.11.4 |
| WORK | local modules plus `logger/dist` |

The fixture roots are read-only for this suite. Scratch state goes to the
system temp dir, and every test removes its own.

## Running

```sh
compat/run.sh <staged-input-root>            # all suites, TAP
compat/run.sh <staged-input-root> --test-name-pattern PORT   # one group
```

Equivalent explicit form:

```sh
AIGENTRY_SURFACE_FIXTURE=<root> \
AIGENTRY_HUB_FIXTURE=<root>/hub \
AIGENTRY_WORK_FIXTURE=<root>/work \
AIGENTRY_PTY_FIXTURE=<root>/pty \
node --test --test-reporter=tap compat/*.test.mjs
```

`run.sh` only sets those four variables and calls `node --test`. It copies
nothing, downloads nothing, starts no service and does not touch git.

`pty/` and `ptymcp/` are **withheld** from the public tree (`fixtures/NOTICE.md`):
neither root carries a LICENSE text and publishing them is the user's open
decision. The two suites that read `pty/` are reported by `run.mjs` as *not
runnable from the public tree: fixture withheld*, named and excluded — never
skipped in silence and never counted as a pass. Point `AIGENTRY_PTY_FIXTURE` at
a telepty 0.11.4 root of your own and both run again.

## Files

| file | covers |
| --- | --- |
| `legacy.test.mjs` | hub CLI registry / resolve / status projection (A-series) |
| `recovery.test.mjs` | backup + restore contract (REC) |
| `store-characterization.test.mjs` | on-disk task store format (CH) |
| `surfaces.test.mjs` | v6 feature-spec surface inventory |
| `telepty-compat.test.mjs` | telepty coordination routes + bin ownership — **not runnable from the public tree: fixture withheld** (`fixtures/pty`) |
| `telepty-plan-cli.test.mjs` | `telepty-plan.mjs` CLI behaviour — **not runnable from the public tree: fixture withheld** (`fixtures/pty`) |
| `telepty-plan.mjs` | helper under test by the CLI suite |
| `portability.test.mjs` | the guards below |
| `run.sh` | the isolated runner |

## Portability guards

`portability.test.mjs` fails the suite if a case regresses on any of:

- a layout-coupled `import … from '../…'` into production code
  (use `AIGENTRY_*_FIXTURE` + dynamic import instead);
- scratch directories created inside a fixture root;
- an artifact written next to a suite source;
- a hard-coded `/Users` or `/home` path;
- run residue (`recovery-*`, `store-ch-*`, `.stage-*`, `snapshot.json`) left in
  the package or a fixture root;
- a fixture root that is unset or missing.

## Optional artifact

`CH-ARTIFACT-01` writes a synthetic `snapshot.json` to the suite's private temp
root, which is deleted on exit. To keep it, set `AIGENTRY_SNAPSHOT_OUT` to a
writable directory outside the source tree.

## Known fixture limitations

These cases assert what the staging can actually show, and say so in their
names. They pass as written; no file has to be removed to get a green suite.

- `A03-CH: WORK schemaVersion-1 sample is NOT present…` — the staged WORK tree
  carries module sources and their own tests but no on-disk store sample, so a
  schemaVersion-1 payload cannot be read back from the fixture. The test
  asserts the absence of any staged store directory rather than a fixed
  directory listing.
