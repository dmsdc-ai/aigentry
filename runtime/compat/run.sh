#!/bin/sh
# Isolated runner for the compat/ regression suite.
#
# Usage:  compat/run.sh <staged-input-root> [extra node --test args]
#
# <staged-input-root> is the one explicit directory that holds the staged
# fixture tree (hub/, work/, pty/, plus the feature specs). Nothing is
# downloaded, copied, spawned as a service, or read from git: the runner only
# sets the fixture variables and calls `node --test`.
#
# The file list comes from compat/suites.mjs, not from a glob: a glob one
# directory deep silently skipped every suite in a subdirectory, and a glob
# that reaches down would sweep up fixtures and run a suite whose fixture is
# not staged. A suite that cannot run is reported BLOCKED and the run exits
# non-zero; BLOCKED is never counted as a pass.
set -eu

ROOT=${1:-}
if [ -z "$ROOT" ] || [ ! -d "$ROOT" ]; then
  echo "usage: $0 <staged-input-root>   (directory containing hub/ work/ pty/)" >&2
  exit 2
fi
shift
ROOT=$(cd "$ROOT" && pwd)

for sub in hub work pty; do
  [ -d "$ROOT/$sub" ] || { echo "missing fixture root: $ROOT/$sub" >&2; exit 2; }
done

HERE=$(cd "$(dirname "$0")" && pwd)

AIGENTRY_SURFACE_FIXTURE="$ROOT"
AIGENTRY_HUB_FIXTURE="$ROOT/hub"
AIGENTRY_WORK_FIXTURE="$ROOT/work"
AIGENTRY_PTY_FIXTURE="$ROOT/pty"
# The subdirectory suites read their own roots, and run.sh set none of them,
# so widening the glob alone would turn them red. Each default points at a
# fixture this tree carries, and each is probed before the run: an unset or
# unstaged one makes that suite BLOCKED, never a silent skip and never a pass.
#
#   http   fixtures/http-source holds apps/server/main.mjs; fixtures/work does not
#   stdio  fixtures/stdiorec is the recorded telepty replay, no live server
#   sdk    no default exists to give: see suites.tsv
AIGENTRY_HTTP_FIXTURE=${AIGENTRY_HTTP_FIXTURE:-"$HERE/fixtures/http-source"}
AIGENTRY_STDIO_FIXTURE=${AIGENTRY_STDIO_FIXTURE:-"$HERE/fixtures/stdiorec"}
# sdk: deliberately no default. The line above is the whole reason; giving one
# that points at a path this set does not carry would say the opposite. Unset,
# the two sdk suites report BLOCKED by name, which is the honest outcome.
AIGENTRY_ADAPTER_DIR=${AIGENTRY_ADAPTER_DIR:-"$HERE/../adapter"}
# One scratch directory outside the tree, made here so a suite never has to
# pick one and never writes into the checkout.
AIGENTRY_SAFE_SCRATCH=${AIGENTRY_SAFE_SCRATCH:-$(mktemp -d "${TMPDIR:-/tmp}/aigentry-compat.XXXXXX")}
export AIGENTRY_SURFACE_FIXTURE AIGENTRY_HUB_FIXTURE AIGENTRY_WORK_FIXTURE \
  AIGENTRY_PTY_FIXTURE AIGENTRY_SDK_FIXTURE AIGENTRY_STDIO_FIXTURE \
  AIGENTRY_HTTP_FIXTURE AIGENTRY_ADAPTER_DIR AIGENTRY_SAFE_SCRATCH

# What ran, what did not, and why — printed, so a reader need not read this file.
node "$HERE/suites.mjs" "$HERE" --print || UNDECLARED=$?
FILES=$(node "$HERE/suites.mjs" "$HERE" --list || true)
[ -n "$FILES" ] || { echo "no runnable suite: everything is BLOCKED or undeclared" >&2; exit 3; }

STATUS=0
# shellcheck disable=SC2086
node --test --test-reporter=tap "$@" $FILES || STATUS=$?
[ "$STATUS" -eq 0 ] || exit "$STATUS"

BLOCKED=$(node "$HERE/suites.mjs" "$HERE" --print | grep -c '^BLOCKED ' || true)
if [ "$BLOCKED" -gt 0 ]; then
  echo "$BLOCKED suite(s) BLOCKED: the tests that did run passed, the blocked ones did not run" >&2
  exit 3
fi
exit "${UNDECLARED:-0}"
