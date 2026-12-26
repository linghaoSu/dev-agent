#!/usr/bin/env bash
set -euo pipefail

manifest=${1:?Specify the deployment manifest}
jq -se --arg mode "${2:-}" --arg repository "${GITHUB_REPOSITORY:?}" --arg tag "${RELEASE_TAG:?}" \
  --arg commit "${GITHUB_SHA:?}" --arg repo "ghcr.io/${GITHUB_REPOSITORY,,}" '
  length == 1 and (.[0] |
  .version == 1 and .repository == $repository and .tag == $tag and
  (.commit == $commit and (.commit | test("^[0-9a-f]{40}$"))) and
  (if ($tag | startswith("v0.0.0-dev.")) then $tag == ("v0.0.0-dev." + $commit) else true end) and
  (keys == ["commit", "images", "repository", "tag", "version"]) and
  (.images as $images |
    # Only rechecking an already published release may include the retired CI image.
    ["postgres", "runner", "server", "web"] as $core |
    (($images | keys) == $core or
      ($mode == "--published" and ($images | keys) == (["ci-tools"] + $core))) and
    all($images | to_entries[]; . as $image |
      ($repo + "-" + $image.key + "@sha256:") as $prefix |
      ($image.value | startswith($prefix) and (ltrimstr($prefix) | test("^[a-f0-9]{64}\\z"))))))
' "$manifest" >/dev/null

docker_config=$(mktemp -d)
trap 'rm -rf -- "$docker_config"' EXIT
printf '%s\n' '{"auths":{"ghcr.io":{}}}' > "$docker_config/config.json"
unset DOCKER_AUTH_CONFIG
export BUILDX_CONFIG="$docker_config/buildx"
mkdir "$BUILDX_CONFIG"
jq -er '.images[]' "$manifest" | while IFS= read -r image; do
  if ! docker --config "$docker_config" buildx imagetools inspect "$image" >/dev/null; then
    printf 'Cannot read %s anonymously. Verify GHCR package visibility and rerun the failed job.\n' "$image" >&2
    exit 1
  fi
done
