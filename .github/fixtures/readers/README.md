# Archived reader releases

This folder holds the source files of four earlier states of this project. They are archived first-party test fixtures. The upgrade and rollback tests start from them to show that old installations can still be read, updated and restored. They are not part of any package, and no product code uses them.

**These are snapshots from development, not a list of published releases.** The table and the tool call each of them a "release" because the installer treats it as one. The name of a snapshot or the version in its `package.json` does not show that it was ever published: `ready46`, `ready47` and `ready49` have the same `package.json` and different files, and `fallback` has the version number of an unpublished development build. For published versions, see the package registry.

The files are covered by the [LICENSE](../../../LICENSE) of this repository (MIT).

## Approved snapshots

Recorded on 2026-12-30. "Approved" means that the tests may use exactly these bytes.

| folder | variable | files | sha256 |
| --- | --- | --- | --- |
| `ready46` | `AIGENTRY_TEST_READY46` | 45 | `d02ee2614ca94c43754f629f2bf550c5482cb5359785c407bb3dffde25cd05d6` |
| `ready47` | `AIGENTRY_TEST_READY47` | 47 | `9a5aa7fb6ea90380eac4ec7e457803e21182d79e43362d1a6c8f910247e17296` |
| `ready49` | `AIGENTRY_TEST_READY49` | 49 | `2c3bfbe256276bc3fbf40a7024676608742619a005a017805aef3ac8822c9fd9` |
| `fallback` | `AIGENTRY_TEST_FALLBACK` | 49 | `5359a898fbbfb6ca89883196a64697aab02559da006535a08d874dd2509600d5` |

The sha256 is taken over `JSON.stringify([[path, sha256], ...])` in the order of `releases.tsv`, with the installer file last. It covers every path, every byte and the order.

## Files

- `sources/`: each of the 97 different files once, named after its sha256. The suffix is `.txt`, so nothing picks them up as code or tests.
- `releases.tsv`: which file belongs where in which release.
- `stage.mjs`: builds the four folders and checks them, as listed below.
- `stage.test.mjs`: tests for `stage.mjs`.

**Never edit a file in `sources/` or a row in `releases.tsv`.** They are records of old states, including their comments and their known limits. Do not copy code from them into the product.

## Use

Linux and macOS, with Node 20.11 or later. There is no download and nothing to install.

```sh
node .github/fixtures/readers/stage.mjs <new root>        # build and check
node .github/fixtures/readers/stage.mjs --check <root>    # check again
```

The root must not exist yet, and it must be outside the checkout. On success the tool prints one `NAME=folder` line for each release, for example for `$GITHUB_ENV`. On any difference it prints none and exits with 1. It never starts the archived files; the tests do that, on their own copies.

## What is checked

Before anything is written:

- The system is Linux or macOS. Any other system is refused at the start.
- `releases.tsv` gives exactly the four digests above, and `sources/` holds exactly the 97 files, each with the content that its name says.
- The root is new, is outside the checkout and has no control character in its path.

In the finished root, after a build and with `--check`:

- There are exactly the listed files: no missing or added file and no empty folder.
- The root and everything in it belong to the current user. Folders have mode 0700 and files 0600. A folder may also have the set-group-ID bit, because Linux passes it on from the folder above.
- Every file is a plain file with one name. Links are refused.
- The four digests match the bytes on disk.

Access control lists are not checked. The result holds for the moment of the check, so run `--check` right before the tests if the root has been used in between.
