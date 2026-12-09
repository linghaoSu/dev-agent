#!/bin/sh
set -eu
fixture=/workspace/.ci-agent-runtime/fixture-codegraph-delay
if [ "${1:-}" = init ] && [ -f "$fixture" ]; then
  rm -f "$fixture"
  printf '%s\n' started > "$fixture.started"
  sleep 35
  /pnpm/codegraph-fixture-original "$@"
  printf '%s\n' indexed > "$fixture.indexed"
else
  exec /pnpm/codegraph-fixture-original "$@"
fi
