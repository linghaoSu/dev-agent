#!/bin/sh
set -eu
fixture=/workspace/.ci-agent-runtime/fixture-codegraph-delay
if [ "${1:-}" = init ] && [ -f "$fixture" ]; then
  rm -f "$fixture"
  printf '%s\n' started > "$fixture.started"
  sleep 35
  /usr/local/bin/codegraph-fixture-original "$@"
  printf '%s\n' indexed > "$fixture.indexed"
else
  exec /usr/local/bin/codegraph-fixture-original "$@"
fi
