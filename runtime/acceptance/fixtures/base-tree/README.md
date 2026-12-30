# Base tree for `product-callers-w3.test.mjs`

A frozen part of this product from before `backup`, `sync`, `devices`, the journal and the knowledge import asked the
native engine. The test runs the same work in a copy of the product and in a copy of this tree, and compares them.

**Do not edit, format or update these files.** They are old on purpose, their comments included. A copy of the current
product here would compare the product with itself.

## Origin

- An unpublished development state of `@dmsdc-ai/aigentry`, version 0.1.2-dev.0, MIT as its `package.json` says.
- 16 of the 209 files of that state, byte for byte. The sha256 of its full file list is
  `0a01a72f1761444c182d439d4bf54818c422bc18dd6b0e8f93d55dbf8cdf8163`.
- No source commit was recorded with it, so none is named here.

## Use

Only through this variable, with an absolute path:

    AIGENTRY_BASE_TREE=<repository>/runtime/acceptance/fixtures/base-tree

It is not a working installation. It has what the comparison opens: the entry with `backup`, `sync --store` and
`devices --store`, the journal and the importer. `runtime/adapter/` is here because the test copies that folder. Other
commands of the entry need files that are not here. There is no `lib/` and no engine, and there must be none.

## Check

In this folder, on a checkout that keeps LF line ends:

    shasum -a 256 -c SHA256SUMS

16 files have to be OK. `bin/aigentry.js` is executable, the other files are not.
