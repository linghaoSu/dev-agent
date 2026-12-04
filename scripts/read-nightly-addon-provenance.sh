#!/usr/bin/env bash
set -euo pipefail

image=${1:?Supply the exact image digest reference}
[[ "$image" =~ @sha256:[0-9a-f]{64}$ ]]
docker buildx imagetools inspect "$image" --format '{{json .Provenance.SLSA}}' |
  jq -e 'select(type == "object" and .buildType == "https://mobyproject.org/buildkit@v1"
    and (.materials | type == "array" and length > 0))'
