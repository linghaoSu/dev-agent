#!/usr/bin/env bash
set -euo pipefail

schema_only=false
if [[ "${1:-}" == --schema-only ]]; then
  schema_only=true
  shift
fi
if (( $# != 5 )); then
  printf 'Usage: %s [--schema-only] RECEIPT RELEASE_TAG RELEASE_COMMIT RECIPE_COMMIT CODEX_VERSION\n' "$0" >&2
  exit 2
fi
receipt=$1 release_tag=$2 release_commit=$3 recipe_commit=$4 codex_version=$5
[[ "$release_tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][a-zA-Z0-9.]+)*$ ]]
[[ "$release_commit" =~ ^[0-9a-f]{40}$ && "$recipe_commit" =~ ^[0-9a-f]{40}$ ]]
[[ "$codex_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
upstream=linghaoSu/dev-agent
prefix=ghcr.io/linghaosu/dev-agent-substrate-codex@sha256:
image="$(jq -ser --arg repo "$upstream" --arg prefix "$prefix" --arg releaseTag "$release_tag" \
  --arg releaseCommit "$release_commit" --arg recipeCommit "$recipe_commit" --arg codexVersion "$codex_version" '
  select(length == 1) | .[0] | select(
    type == "object" and keys == ["codexVersion","component","image","platform","recipeCommit","releaseCommit","releaseTag","repository","version"]
    and .version == 1 and .component == "substrate-codex" and .repository == $repo and .platform == "linux/amd64"
    and .releaseTag == $releaseTag and .releaseCommit == $releaseCommit
    and .recipeCommit == $recipeCommit and .codexVersion == $codexVersion
    and (.image | type == "string" and startswith($prefix) and (ltrimstr($prefix) | test("^[a-f0-9]{64}$")))
  ) | .image
' "$receipt")"
if [[ "$schema_only" == false ]]; then
  config=$(mktemp -d)
  trap 'rm -rf -- "$config"' EXIT
  printf '{"auths":{"ghcr.io":{}}}\n' > "$config/config.json"
  unset DOCKER_AUTH_CONFIG
  export BUILDX_CONFIG="$config/buildx"
  mkdir "$BUILDX_CONFIG"
  docker --config "$config" buildx imagetools inspect "$image" >/dev/null
  docker --config "$config" pull --platform linux/amd64 "$image" >/dev/null
  [[ "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" == linux/amd64 ]]
  [[ "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.source" }}' "$image")" == "https://github.com/$upstream" ]]
  [[ "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$image")" == "$recipe_commit" ]]
  [[ "$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.codex-cli.version" }}' "$image")" == "$codex_version" ]]
  [[ "$(docker run --rm --network none --entrypoint codex "$image" --version)" == "codex-cli $codex_version" ]]
fi
printf '%s\n' "$image"
