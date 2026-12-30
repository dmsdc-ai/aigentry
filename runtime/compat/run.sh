#!/bin/sh
# Isolated runner for the compat/ regression suite, for a POSIX shell.
#
# Usage:  compat/run.sh <staged-input-root> [extra node --test args]
#
# run.mjs is the runner. This file used to keep its own copy of the fixture
# variables and of what counts as missing, and the two answers drifted apart:
# one refused a run the other called clean. It now only hands over, so a run
# started here and a run started on Windows obey one rule and exit alike.
#
# Exit status is run.mjs's: 0 every declared suite ran and passed, 2 usage or a
# missing root, 3 a suite is BLOCKED or lacks a case, 4 the suite table and
# the directory disagree, anything else the status of `node --test`.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
exec node "$HERE/run.mjs" "$@"
