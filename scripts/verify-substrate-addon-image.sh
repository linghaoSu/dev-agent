#!/usr/bin/env bash
set -euo pipefail

private_question=false
if [[ "${1:-}" == --private-question ]]; then
  private_question=true
  shift
fi
session_turn=false
if [[ "${1:-}" == --session-turn ]]; then
  [[ "$private_question" == false ]]
  session_turn=true
  shift
fi
schema_only=false
if [[ "${1:-}" == --schema-only ]]; then
  [[ "$private_question" == false && "$session_turn" == false ]]
  schema_only=true
  shift
fi
if (( $# != 7 && $# != 9 )); then
  printf 'Usage: %s [--schema-only | --private-question | --session-turn] RECEIPT COMPONENT RELEASE_TAG RELEASE_COMMIT RECIPE_COMMIT IMAGE_VERSION APPROVED_IMAGE [APPROVED_CODEX_BASE APPROVED_CODEX_BASE_RECIPE]\n' "$0" >&2
  exit 2
fi
receipt=$1 component=$2 release_tag=$3 release_commit=$4 recipe_commit=$5 image_version=$6 approved_image=$7
if [[ "$private_question" == true ]]; then [[ "$component" == codex ]]; fi
if [[ "$session_turn" == true ]]; then [[ "$component" == codex-session ]]; fi
base_image=${8:-} base_recipe=${9:-}
if [[ "$component" != codex-session ]]; then (( $# == 7 )); fi
repo=linghaoSu/dev-agent
prefix="ghcr.io/linghaosu/dev-agent-substrate-$component@sha256:"
[[ "$release_tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][a-zA-Z0-9.]+)*$ ]]
[[ "$release_commit" =~ ^[a-f0-9]{40}$ && "$recipe_commit" =~ ^[a-f0-9]{40}$ ]]
case "$component" in
  codex|claude-review|codex-playwright) [[ "$image_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ;;
  codex-session)
    [[ "$image_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
    [[ "$base_image" =~ ^ghcr\.io/linghaosu/dev-agent-substrate-codex@sha256:[a-f0-9]{64}$ && "$base_recipe" =~ ^[a-f0-9]{40}$ ]]
    ;;
  manager|checkout|review-index|playwright|plannotator|profile-checkout|view-diff|dependency-scan|dependency-index|rebase-manager|view-hover|go-hover|vue-hover|go-hover-durable|vue-hover-durable) [[ "$image_version" == "$release_tag" ]] ;;
  *) exit 2 ;;
esac
[[ "$approved_image" == "$prefix"* && "${approved_image#"$prefix"}" =~ ^[a-f0-9]{64}$ ]]
jq -se --arg repo "$repo" --arg component "$component" --arg releaseTag "$release_tag" \
  --arg releaseCommit "$release_commit" --arg recipeCommit "$recipe_commit" \
  --arg imageVersion "$image_version" --arg image "$approved_image" \
  --arg baseImage "$base_image" --arg baseRecipeCommit "$base_recipe" '
  . == [{ version: 1, platform: "linux/amd64", repository: $repo,
    component: $component, releaseTag: $releaseTag, releaseCommit: $releaseCommit,
    recipeCommit: $recipeCommit, imageVersion: $imageVersion, image: $image }
    + if $baseImage == "" then {} else { baseImage: $baseImage, baseRecipeCommit: $baseRecipeCommit } end]
' "$receipt" >/dev/null
if [[ "$schema_only" == false ]]; then
  signer_workflow=${SUBSTRATE_ADDON_SIGNER_WORKFLOW:-.github/workflows/substrate-addon-image.yml}
  case "$signer_workflow" in
    .github/workflows/substrate-addon-image.yml|.github/workflows/ci-and-release.yml) ;;
    *) echo "Refusing untrusted signer workflow: $signer_workflow" >&2; exit 2 ;;
  esac
  if ! gh attestation verify "oci://$approved_image" --repo "$repo" \
      --signer-workflow "$repo/$signer_workflow" \
      --source-ref refs/heads/main --source-digest "$recipe_commit" --deny-self-hosted-runners >&2; then
    alt_workflow=".github/workflows/ci-and-release.yml"
    if [[ "$signer_workflow" == "$alt_workflow" ]]; then alt_workflow=".github/workflows/substrate-addon-image.yml"; fi
    gh attestation verify "oci://$approved_image" --repo "$repo" \
      --signer-workflow "$repo/$alt_workflow" \
      --source-ref refs/heads/main --source-digest "$recipe_commit" --deny-self-hosted-runners >&2
  fi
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
  if [[ "$private_question" == true ]]; then
    [[ "$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.substrate.private-question" }}' "$approved_image")" == v1 ]]
  fi
  if [[ "$component" == codex || "$component" == codex-session || "$component" == codex-playwright ]]; then
    [[ "$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.codex-cli.version" }}' "$approved_image")" == "$image_version" ]]
  elif [[ "$component" == claude-review ]]; then
    [[ "$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.claude-cli.version" }}' "$approved_image")" == "$image_version" ]]
  fi
  if [[ "$component" == codex-session ]]; then
    if [[ "$session_turn" == true ]]; then
      [[ "$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.substrate.session-turn" }}' "$approved_image")" == v1 ]]
    fi
    source "$(dirname "${BASH_SOURCE[0]}")/substrate-codex-base.sh"
    verify_substrate_codex_base "$base_image" "$base_recipe" "$image_version" --config "$config"
    [[ "$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.substrate.codex-base" }}' "$approved_image")" == "$base_image" ]]
    [[ "$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.substrate.codex-base-recipe-commit" }}' "$approved_image")" == "$base_recipe" ]]
    base_layers=$(docker image inspect --format '{{json .RootFS.Layers}}' "$base_image")
    session_layers=$(docker image inspect --format '{{json .RootFS.Layers}}' "$approved_image")
    jq -en --argjson base "$base_layers" --argjson session "$session_layers" '
      ($base | length) > 0 and ($session | length) > ($base | length) and $session[:($base | length)] == $base
    ' >/dev/null
  fi
fi
printf '%s\n' "$approved_image"
