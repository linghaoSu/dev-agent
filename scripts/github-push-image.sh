#!/usr/bin/env bash
set -euo pipefail

image=${1:?Supply the built image tag}
output=$(mktemp)
trap 'rm -f "$output"' EXIT

# Registry manifest publication can fail after its layers were accepted.
for attempt in 1 2 3; do
  if docker push "$image" >"$output" 2>&1; then
    cat "$output"
    exit 0
  fi
  cat "$output" >&2
  if [[ "$attempt" == 3 ]]; then
    exit 1
  fi
  sleep "$((attempt * 10))"
done
