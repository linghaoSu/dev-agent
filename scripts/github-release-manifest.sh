#!/usr/bin/env bash
set -euo pipefail

manifest=${1:?Specify the deployment manifest}
jq -e --arg repository "${GITHUB_REPOSITORY:?}" --arg tag "${RELEASE_TAG:?}" \
  --arg commit "${GITHUB_SHA:?}" --arg repo "ghcr.io/${GITHUB_REPOSITORY,,}" '
  .version == 1 and .repository == $repository and .tag == $tag and
  (.commit == $commit and (.commit | test("^[0-9a-f]{40}$"))) and
  (if ($tag | startswith("v0.0.0-dev.")) then $tag == ("v0.0.0-dev." + $commit) else true end) and
  (if ($tag | startswith("v0.0.0-dev.")) or ($tag | test("^v0[.]0[.]0-nightly[.][0-9]{8}$")) then
    (.axRunner | type == "string" and startswith($repo + "-ax-runner@sha256:") and
      (ltrimstr($repo + "-ax-runner@sha256:") | test("^[a-f0-9]{64}$")))
  else true end) and
  (.images as $images |
    ($images | keys) == ["ci-tools", "postgres", "runner", "server", "web"] and
    all($images | to_entries[]; . as $image |
      ($repo + "-" + $image.key + "@sha256:") as $prefix |
      ($image.value | startswith($prefix) and (ltrimstr($prefix) | test("^[a-f0-9]{64}$")))))
' "$manifest" >/dev/null

docker_config=$(mktemp -d)
trap 'rm -rf -- "$docker_config"' EXIT
printf '%s\n' '{"auths":{"ghcr.io":{}}}' > "$docker_config/config.json"
unset DOCKER_AUTH_CONFIG
export BUILDX_CONFIG="$docker_config/buildx"
mkdir "$BUILDX_CONFIG"
jq -er '.images[], .axRunner // empty' "$manifest" | while IFS= read -r image; do
  if ! docker --config "$docker_config" buildx imagetools inspect "$image" >/dev/null; then
    printf 'Cannot read %s anonymously. Verify GHCR package visibility and rerun the failed job.\n' "$image" >&2
    exit 1
  fi
done
