# Releasing `@dmsdc-ai/aigentry`

`.github/workflows/release.yml` is the only way a version is published. It publishes
prereleases, under the dist-tag `next`. It never moves `latest`, and never moves `next` back.

| you push | what happens |
| --- | --- |
| a branch | a rehearsal: build, pack, inspect, install on four systems, compare with 0.2.0, `npm publish --dry-run` |
| a tag `v<version>` | the same, plus CI and CT for that commit, your approval, the publish, and the checks after it |

The release branch is written in the workflow. A tag on a commit outside it is refused. There is
no repository variable and no token to set. When that branch has been merged and removed, every tag
is refused until a reviewed commit names the next branch in `RELEASE_BRANCH`.

## Set up once

1. **npm**, package settings, *Trusted publisher*: GitHub Actions, organisation `dmsdc-ai`,
   repository `aigentry`, workflow `release.yml`, environment `npm-publish`. Then disallow
   publishing with tokens. Do not add an npm token to the repository.
2. **GitHub**, *Settings → Environments → `npm-publish`*:
   - add a required reviewer;
   - under *Deployment branches and tags* choose *Selected branches and tags*, and add one rule:
     tag `v*`;
   - switch off *Allow administrators to bypass configured protection rules*.
3. **GitHub**, *Settings → Rules → Rulesets*: a tag ruleset for `v*` that restricts creating,
   updating and deleting. Only the people who release are on its bypass list.

The third step matters because a tag runs the `release.yml` of the commit it names. Whoever may
create a `v*` tag can bring a changed copy, without these checks and with a summary of its own.
After that only the reviewer protects the package. The workflow does not check this step.

A tag is refused when the reviewer or the tag rule is missing, or when GitHub reports that
administrators may bypass the rules. GitHub does not always report that last setting, and the
workflow cannot see the npm page at all. Look at both yourself before the first tag.

## Publish a version

1. Set `version` in `package.json` on the release branch, in the form `X.Y.Z-next.N`. It must be
   higher than what `latest` and `next` name on npm.
2. Push, and wait until `ci`, `ct` and `release` are green for that commit. `release` warns about
   each row of `.github/ci/expected-content.tsv` that is still `awaiting` and about internal names
   in the package. A tag is refused for either.
3. Tag that commit `v<version>` and push the tag.
4. When the `publish` job asks for approval, look up the commit on GitHub first, not in the
   summary, and check that it is on the release branch. Then open the run summary. It shows the
   commit, the version, the tarball with its SHA-256 and SHA-512, the digest of each engine, and
   what `latest` and `next` are now and will be afterwards. It also shows the comparison with
   0.2.0 and the rules of the environment. Approve only if all of it is what you expect.
5. Afterwards, set the next version on the branch. A rehearsal of a version that is already
   public is red on purpose.

Tags are handled one at a time, and a run that is waiting for approval holds the queue. GitHub
keeps one more run waiting; a third tag replaces that one, which then publishes nothing. Reject a
release you do not want instead of leaving it open.

## When a run is red

- **Before `publish`:** nothing left the run. Fix the cause. If the tree must change, use a new
  version and a new tag.
- **`engine` names a folder of the machine that built it:** the build replaces the cargo home and
  the checkout by the words `cargo` and `aigentry`. Another folder got in. Add it to `RUSTFLAGS`.
- **`assemble` lists files:** the tarball and `package-files.tsv` differ. Read the file it names,
  then either add its row or keep it out of the package.
- **`assemble` lists internal names:** on a branch this is a warning, for a tag it is an error.
  Say it in plain words in the file it names.
- **`assemble` speaks of the review of the example page:** that page may not be edited, so
  `REVIEWED_PAGE` in `inspect-package.mjs` counts each token of it that only looks like an internal
  name, for one hash. The message names what differs. A new page needs a new review: look at every
  use, then change the tokens, the counts and the hash there and in the page's row in one commit. Only
  colours and that one condition of its code can be entered. With any other token the page may not ship.
- **`assemble` speaks of an allowed line:** two values of public answers and some colours only look
  like internal names. `ALLOWED_LINES` in `inspect-package.mjs` holds each of those lines whole, with
  its file and how often it is there, and every run prints them. The message means that such a line
  changed, is there more or less often, or is in a comment, or that its value also stands elsewhere.
  It stops a branch as well as a tag. Read the file. Correct the row in a reviewed commit if it is
  still that public value or a colour. Otherwise reword the file.
- **`dry-run` says the version cannot be published:** `behind` means npm has the same or a higher
  version. `different` means this version is public with other bytes. `unreadable` means that
  `latest` or `next` has another form than `X.Y.Z` or `X.Y.Z-next.N`. No `next` at all is fine.
- **`old-callers`:** a command answers differently than it did in 0.2.0. Restore the answer, or
  change `old-caller-contract.tsv` in a reviewed commit that says why.
- **`publish` failed:** *Re-run failed jobs* is safe. It uses the same tarball, and when npm
  already holds those bytes it skips the publish and goes on to the checks. *Re-run all jobs*
  builds new engines; if the version was already published, their different bytes are refused.

### After a failed verification

The version is public by then, and npm never lets a version be replaced. Nothing is undone
automatically. Point `next` back with `npm dist-tag add @dmsdc-ai/aigentry@<previous> next`
(or `npm dist-tag rm @dmsdc-ai/aigentry next` if there was none), deprecate the bad version,
and release a new one.

## What users should know

### Plan a local update first

The optional `modules/installer/local-release.mjs` installs a release from a local folder and takes
no part in publishing. Its `plan-update` action changes nothing and reports whether `forward` and
`rollback` are permitted. If `reversible` is false, stay on the active release.

For an existing installation, use the installer from the new release, because an earlier one can
refuse a layout it does not know. Run `plan-update` before `install`, which can succeed even if a
later `rollback` would be refused.

The installer checks program files against current and earlier layouts and never opens a user's data
folder. Even a reversible plan cannot promise that every folder opens or that an earlier change can
be repeated.

Plans and completed switches may include `unchecked.forward` for the update or `unchecked.rollback`
for the way back. The release reached that way refuses a whole folder that holds the named data.
`decision-link` is a kind of record, and `large-integer` means the numbers described below. Back up
the data folder and verify the backup before any switch. If the folder holds named data, or you
cannot tell, do not switch it in that direction.

A condition in `unchecked` does not by itself cause a nonzero exit code. Scripts must inspect the
plan's result before switching.

### Large whole numbers

Earlier releases may have saved rounded values for whole numbers beyond ±9007199254740991. This
release can read them in tasks and notes, but may refuse a new or repeated change with one.
Such a record can be read-only in the web editor. Send exact digits as text in a new change, and
never edit the stored original by hand.

If an earlier release left an edit with such a number in its sync queue, that edit stays unsent and
later queued edits wait behind it.

If a device reports a rejected edit, later edits of that record can stay on hold. Treat them as
unsent, and keep old folders and verified backups.

### The One UI example

`examples/one-ui` is a practice page with simulated devices, sessions and replies. It connects to no
real device or AI account, so it cannot show that real orchestration works. Never enter real
credentials there.

## Install scripts

The package itself has none. Every install in the workflow uses `--ignore-scripts`, so the
scripts of its dependencies are never run there. A user's own `npm install` does run them:

| dependency | range | install script |
| --- | --- | --- |
| `@dmsdc-ai/aterm` | `^0.2.14` | `postinstall` |
| `@dmsdc-ai/aigentry-telepty` | `^0.8.5` | `postinstall` |
| `@dmsdc-ai/aigentry-devkit` | `^0.1.14` | `postinstall` |
| `@dmsdc-ai/aigentry-brain` | `^0.3.1` | `postinstall` |
| `@dmsdc-ai/aigentry-deliberation` | `^0.0.47` | none |

This is what npm reported for 0.2.14, 0.8.5, 0.1.14, 0.3.1 and 0.0.47. Their own dependencies
were not looked at. `inspect-package.mjs` refuses any other dependency or range, so that this
table is read again when one changes.

## The files

| file | job |
| --- | --- |
| `assemble-engines.mjs` | checks each built engine, places all four, writes the manifest |
| `package-files.tsv` | the exact name of every file the package may hold, and must hold |
| `inspect-package.mjs` | reads the packed tarball back and lists every reason not to publish it; holds the allowed lines and the review of the example page |
| `check-install.mjs` | starts the installed command: version, help, status, one engine answer |
| `old-caller-contract.mjs`, `.tsv` | ten answers of an installed 0.2.0, compared with this build |
| `*.test.mjs` | what these tools must refuse; the workflow runs them first |

None of them is in the package. The other files in this directory are separate tools and are not
part of this workflow.
