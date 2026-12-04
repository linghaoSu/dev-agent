#!/usr/bin/env bash
set -euo pipefail

manifest=${1:?Specify the deployment manifest}
jq -e --arg repository "${GITHUB_REPOSITORY:?}" --arg tag "${RELEASE_TAG:?}" \
  --arg commit "${GITHUB_SHA:?}" --arg repo "ghcr.io/${GITHUB_REPOSITORY,,}" '
  .version == 1 and .repository == $repository and .tag == $tag and
  (.commit == $commit and (.commit | test("^[0-9a-f]{40}$"))) and
  (.images as $images |
    ($images | keys) == ["ci-tools", "postgres", "runner", "server", "web"] and
    all($images | to_entries[]; . as $image |
      ($repo + "-" + $image.key + "@sha256:") as $prefix |
      ($image.value | startswith($prefix) and (ltrimstr($prefix) | test("^[a-f0-9]{64}$")))))
' "$manifest" >/dev/null
