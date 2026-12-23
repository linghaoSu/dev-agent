#!/usr/bin/env bash
set -euo pipefail

image=${1:?Supply an image digest reference}
# A completed registry push can precede the manifest becoming readable.
for attempt in 1 2 3; do
  if docker buildx imagetools inspect "$image"; then
    exit 0
  fi
  if [[ "$attempt" == 3 ]]; then
    exit 1
  fi
  sleep "$((attempt * 10))"
done
