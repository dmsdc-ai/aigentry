#!/bin/sh
# Isolated runner for the compat/ regression suite (task 1384).
#
# Usage:  compat/run.sh <staged-input-root> [extra node --test args]
#
# <staged-input-root> is the one explicit directory that holds the staged
# fixture tree (hub/, work/, pty/, plus the feature specs). Nothing is
# downloaded, copied, spawned as a service, or read from git: the runner only
# sets the four fixture variables and calls `node --test`.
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

AIGENTRY_SURFACE_FIXTURE="$ROOT" \
AIGENTRY_HUB_FIXTURE="$ROOT/hub" \
AIGENTRY_WORK_FIXTURE="$ROOT/work" \
AIGENTRY_PTY_FIXTURE="$ROOT/pty" \
exec node --test --test-reporter=tap "$@" "$HERE"/*.test.mjs
