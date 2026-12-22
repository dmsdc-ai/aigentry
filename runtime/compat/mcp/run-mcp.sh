#!/bin/sh
# Isolated runner for the MCP compat cases.
#
#     compat/mcp/run-mcp.sh [--stdio <telepty-0.11.4-root>] [extra node --test args]
#
# compat/run.sh:30 globs "$HERE"/*.test.mjs only, so subdirectories (stdio/,
# sdk/, http/, mcp/) are never reached. U6 ships this runner so the MCP cases
# are runnable before that glob is widened — see ../../units/U6/REQUEST-engine.md.
#
# Nothing is downloaded, no port is opened, no credential is read. With
# --stdio absent, the telepty-comparison file is skipped here (it hard-fails as
# *blocked*, not pass, when AIGENTRY_STDIO_FIXTURE is unset: ../stdio/harness.mjs:15).
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
STDIO=""
if [ "${1:-}" = "--stdio" ]; then
  [ $# -ge 2 ] || { echo "usage: $0 [--stdio <root>] [node --test args]" >&2; exit 2; }
  STDIO=$(cd "$2" && pwd)
  shift 2
  [ -f "$STDIO/mcp-server/index.mjs" ] ||
    { echo "missing dependency: $STDIO/mcp-server/index.mjs (blocked, not pass)" >&2; exit 2; }
  # harness.mjs:13-15 checks only the entry file, so a fixture staged without its
  # installed modules times out instead of reporting blocked. Measured on the
  # ptymcp capture, which is withheld from the public tree (fixtures/NOTICE.md):
  # no node_modules, so the server cannot start. Report it, never pass it.
  [ -d "$STDIO/node_modules/@modelcontextprotocol/sdk" ] ||
    { echo "missing dependency: $STDIO/node_modules/@modelcontextprotocol/sdk not installed -> telepty-comparison cases are BLOCKED, not failing (offline: no install)" >&2; exit 3; }
fi

FILES="$HERE/aigentry-mcp.test.mjs"
if [ -n "$STDIO" ]; then
  FILES="$FILES $HERE/../stdio/mcp-stdio.test.mjs"
  AIGENTRY_STDIO_FIXTURE="$STDIO"
  export AIGENTRY_STDIO_FIXTURE
else
  echo "note: AIGENTRY_STDIO_FIXTURE absent -> telepty-comparison cases are BLOCKED, not passing" >&2
fi

# shellcheck disable=SC2086
exec node --test --test-reporter=tap --test-timeout=20000 "$@" $FILES
