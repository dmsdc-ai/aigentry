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
| `support/` | Windows only: the POSIX model for the captured code, and the checks of Windows itself (see below) |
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

## Windows: what a pass shows

Windows has no numeric file owner, keeps no permission bits and refuses `fchmod` and `fsync`
on a directory. The captured store, data API and backup need all of these. **Unmodified, they do
not work on Windows:** they stop with an error before they give a receipt.

To test their logic there anyway, the store, HTTP, surface and recovery suites run them over a
test-only model in `support/`. Read a Windows result by its case name:

| case name | what a pass shows |
| --- | --- |
| ends in `[POSIX model]` | the captured logic over the model. Nothing about Windows |
| starts with `WIN-NATIVE` | what Windows itself answered. The model may have made the thing that is judged, see below |
| starts with `WIN-MODEL` | the captured code refuses a foreign owner and a loose mode; the store suite also checks that altered bytes do not get the model |
| starts with `WIN-LEDGER` | exactly the checks in `support/windows-evidence.tsv` ran |
| anything else | an ordinary case. The HTTP case for the private run root also makes one native check |

What this means on Windows:

- **Durability is not shown.** A receipt says `durable: true` because the captured code always
  says so. Windows flushes the file but refuses to flush the directory, so a new entry may be
  lost in a crash. `WIN-NATIVE` asserts that refusal. One such case in the store suite and one in
  the HTTP suite first make a receipt over the model. That receipt exists only because the model
  turned the refusal into a success. Only the recorded answers of Windows count there.
- **A mode protects nothing.** 0700 leaves the same bits and access rules as 0777. The scratch
  directory is private only if the temp directory it inherits from is. If others may open yours,
  the owner-only checks fail. Point `TEMP` at a directory of your own.
- **Node cannot tell who owns a file.** The checks ask Windows for the real owner and access
  rules. They start the built-in Windows PowerShell, which only reads. Where it is missing or
  restricted, these checks fail. Unless `SystemRoot` is a plain absolute path, nothing is started.
  The store directory they judge is real, but the captured code made it over the model.
- **The parents of the scratch directory are not judged.** The backup code sees that directory
  as the whole disk.
- **The model has small limits of its own.** It also stands in for two open flags and for the
  volume id of an open file. It remembers deleted entries until the process ends. If the process
  is killed, a scratch copy of the captured modules stays in the temp directory. The header of
  `support/legacy-posix.mjs` lists all of this.

Each of the four suites ends with one `compat-windows-evidence` line that counts native and
modelled cases and checks apart. A `--test-name-pattern` that selects `WIN-LEDGER` without the
rest of its suite fails, because the other checks did not run. A `compat-platform-model` line names
each stand-in in use and what the host answered. macOS and Linux use no model and print none of these.

## Optional artifact

`CH-ARTIFACT-01` writes a synthetic `snapshot.json` to the suite's private temp
root, which is deleted on exit. To keep it, set `AIGENTRY_SNAPSHOT_OUT` to a
writable directory outside the source tree. The case fails if the file would hold a
local path, in Windows or POSIX spelling.

## Known fixture limitations

These cases assert what the staging can actually show, and say so in their
names. They pass as written; no file has to be removed to get a green suite.

- `A03-CH: WORK schemaVersion-1 sample is NOT present…` — the staged WORK tree
  carries module sources and their own tests but no on-disk store sample, so a
  schemaVersion-1 payload cannot be read back from the fixture. The test
  asserts the absence of any staged store directory rather than a fixed
  directory listing.
