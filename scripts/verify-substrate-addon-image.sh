#!/usr/bin/env bash
set -euo pipefail

schema_only=false
if [[ "${1:-}" == --schema-only ]]; then
  schema_only=true
  shift
fi
if (( $# != 7 )); then
  printf 'Usage: %s [--schema-only] RECEIPT COMPONENT RELEASE_TAG RELEASE_COMMIT RECIPE_COMMIT IMAGE_VERSION APPROVED_IMAGE\n' "$0" >&2
  exit 2
fi
receipt=$1 component=$2 release_tag=$3 release_commit=$4 recipe_commit=$5 image_version=$6 approved_image=$7
repo=linghaoSu/dev-agent
prefix="ghcr.io/linghaosu/dev-agent-substrate-$component@sha256:"
[[ "$release_tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][a-zA-Z0-9.]+)*$ ]]
[[ "$release_commit" =~ ^[a-f0-9]{40}$ && "$recipe_commit" =~ ^[a-f0-9]{40}$ ]]
case "$component" in
  codex|codex-playwright|claude-review) [[ "$image_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ;;
  manager|checkout|playwright) [[ "$image_version" == "$release_tag" ]] ;;
  *) exit 2 ;;
esac
[[ "$approved_image" == "$prefix"* && "${approved_image#"$prefix"}" =~ ^[a-f0-9]{64}$ ]]
jq -se --arg repo "$repo" --arg component "$component" --arg releaseTag "$release_tag" \
  --arg releaseCommit "$release_commit" --arg recipeCommit "$recipe_commit" \
  --arg imageVersion "$image_version" --arg image "$approved_image" '
  . == [{ version: 1, platform: "linux/amd64", repository: $repo,
    component: $component, releaseTag: $releaseTag, releaseCommit: $releaseCommit,
    recipeCommit: $recipeCommit, imageVersion: $imageVersion, image: $image }]
' "$receipt" >/dev/null
if [[ "$schema_only" == false ]]; then
  gh attestation verify "oci://$approved_image" --repo "$repo" \
    --signer-workflow "$repo/.github/workflows/substrate-addon-image.yml" \
    --source-ref refs/heads/main --source-digest "$recipe_commit" --deny-self-hosted-runners >&2
  config=$(mktemp -d)
  trap 'rm -rf -- "$config"' EXIT
  printf '{"auths":{"ghcr.io":{}}}\n' > "$config/config.json"
  unset DOCKER_AUTH_CONFIG
  docker --config "$config" pull --platform linux/amd64 "$approved_image" >/dev/null
  [[ "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$approved_image")" == linux/amd64 ]]
  [[ "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.source" }}' "$approved_image")" == "https://github.com/$repo" ]]
  [[ "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$approved_image")" == "$recipe_commit" ]]
  [[ "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' "$approved_image")" == "$image_version" ]]
  [[ "$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.substrate.component" }}' "$approved_image")" == "$component" ]]
  if [[ "$component" == codex || "$component" == codex-playwright ]]; then
    [[ "$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.codex-cli.version" }}' "$approved_image")" == "$image_version" ]]
  elif [[ "$component" == claude-review ]]; then
    [[ "$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.claude-cli.version" }}' "$approved_image")" == "$image_version" ]]
  fi
fi
printf '%s\n' "$approved_image"
