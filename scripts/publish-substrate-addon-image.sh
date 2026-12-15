#!/usr/bin/env bash
set -euo pipefail
umask 077

[[ "$GITHUB_REPOSITORY" == linghaoSu/dev-agent && "$GITHUB_REF" == refs/heads/main ]]
[[ "$GITHUB_SHA" == "$(git rev-parse HEAD)" && "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]]
[[ "$RELEASE_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][a-zA-Z0-9.]+)*$ ]]
base_image=${CODEX_BASE:-}
base_recipe=${CODEX_BASE_RECIPE_COMMIT:-}
base_labels=()
if [[ "$COMPONENT" != codex-session ]]; then
  [[ -z "$base_image" && -z "$base_recipe" ]]
fi
case "$COMPONENT" in
  codex|codex-playwright)
    [[ "$CODEX_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
    recipe=docker/substrate-codex-runner.Dockerfile
    image_version=$CODEX_VERSION
    build_args=(--build-arg "CODEX_CLI_VERSION=$CODEX_VERSION")
    if [[ "$COMPONENT" == codex-playwright ]]; then
      build_args+=(--target substrate-codex-playwright-client)
    fi
    ;;
  codex-session)
    # Keep this version aligned with the Session observer and its stock Kind proof.
    [[ "$CODEX_VERSION" == 0.174.0 ]]
    [[ "$base_image" =~ ^ghcr\.io/linghaosu/dev-agent-substrate-codex@sha256:[a-f0-9]{64}$ && "$base_recipe" =~ ^[a-f0-9]{40}$ ]]
    source "$(dirname "${BASH_SOURCE[0]}")/substrate-codex-base.sh"
    verify_substrate_codex_base "$base_image" "$base_recipe" "$CODEX_VERSION"
    recipe=docker/substrate-codex-session.Dockerfile
    image_version=$CODEX_VERSION
    build_args=(--build-arg "CODEX_BASE=$base_image")
    base_labels=(--label "io.dev-agent.substrate.codex-base=$base_image" \
      --label "io.dev-agent.substrate.codex-base-recipe-commit=$base_recipe")
    ;;
  manager|checkout)
    [[ -z "$CODEX_VERSION" ]]
    recipe="docker/substrate-review-$COMPONENT.Dockerfile"
    image_version=$RELEASE_TAG
    build_args=()
    ;;
  review-index)
    [[ -z "$CODEX_VERSION" ]]
    recipe=docker/substrate-review-index.Dockerfile
    image_version=$RELEASE_TAG
    build_args=()
    ;;
  dependency-scan|dependency-index)
    [[ -z "$CODEX_VERSION" ]]
    recipe=docker/substrate-dependency-scan.Dockerfile
    image_version=$RELEASE_TAG
    target=go-symbols
    if [[ "$COMPONENT" == dependency-index ]]; then target=index-symbols; fi
    build_args=(--target "$target")
    ;;
  rebase-manager)
    [[ -z "$CODEX_VERSION" ]]
    recipe=docker/substrate-rebase-manager.Dockerfile
    image_version=$RELEASE_TAG
    build_args=()
    ;;
  view-diff)
    [[ -z "$CODEX_VERSION" ]]
    recipe=docker/substrate-view-diff.Dockerfile
    image_version=$RELEASE_TAG
    build_args=()
    ;;
  view-hover)
    [[ -z "$CODEX_VERSION" ]]
    recipe=docker/substrate-view-hover.Dockerfile
    image_version=$RELEASE_TAG
    build_args=()
    ;;
  go-hover-durable)
    [[ -z "$CODEX_VERSION" ]]
    recipe=docker/substrate-go-hover-prewarm.Dockerfile
    image_version=$RELEASE_TAG
    build_args=(--target durable)
    ;;
  go-hover)
    [[ -z "$CODEX_VERSION" ]]
    recipe=docker/substrate-go-hover-prewarm.Dockerfile
    image_version=$RELEASE_TAG
    build_args=()
    ;;
  vue-hover-durable)
    [[ -z "$CODEX_VERSION" ]]
    recipe=docker/substrate-vue-hover.Dockerfile
    image_version=$RELEASE_TAG
    build_args=(--target durable)
    ;;
  vue-hover)
    [[ -z "$CODEX_VERSION" ]]
    recipe=docker/substrate-vue-hover.Dockerfile
    image_version=$RELEASE_TAG
    build_args=()
    ;;
  plannotator)
    [[ -z "$CODEX_VERSION" ]]
    recipe=docker/server-with-plannotator.Dockerfile
    image_version=$RELEASE_TAG
    build_args=(--target substrate-plannotator --build-arg SERVER_BASE_IMAGE=scratch)
    ;;
  playwright)
    [[ -z "$CODEX_VERSION" ]]
    recipe=docker/runner.Dockerfile
    image_version=$RELEASE_TAG
    build_args=(--target substrate-playwright)
    ;;
  profile-checkout)
    [[ -z "$CODEX_VERSION" ]]
    recipe=docker/substrate-project-reference.Dockerfile
    image_version=$RELEASE_TAG
    build_args=()
    ;;
  claude-review)
    [[ -z "$CODEX_VERSION" ]]
    recipe=docker/substrate-claude-runner.Dockerfile
    image_version="$(jq -er '.dependencies["@anthropic-ai/claude-code"]' docker/agent-addons/package.json)"
    [[ "$image_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
    build_args=()
    ;;
  *) exit 2 ;;
esac
work=$(mktemp -d "$RUNNER_TEMP/substrate-addon.XXXXXXXX")
repository="ghcr.io/linghaosu/dev-agent-substrate-$COMPONENT"
asset="substrate-$COMPONENT-$image_version-$GITHUB_SHA.json"
receipt="$work/$asset"

gh api "repos/$GITHUB_REPOSITORY/releases/tags/$RELEASE_TAG" > "$work/release.json"
jq -e --arg tag "$RELEASE_TAG" 'select(.tag_name == $tag and .draft == false and .published_at != null)' "$work/release.json" >/dev/null
release_commit="$(gh api "repos/$GITHUB_REPOSITORY/commits/$RELEASE_TAG" --jq .sha)"
[[ "$release_commit" =~ ^[a-f0-9]{40}$ ]]

if jq -e --arg asset "$asset" 'any(.assets[]; .name == $asset)' "$work/release.json" >/dev/null; then
  checksum="$(jq -er --arg asset "$asset" '
    [.assets[] | select(.name == $asset)] | select(length == 1) | .[0]
    | select(.state == "uploaded") | .digest | select(test("^sha256:[a-f0-9]{64}$"))
  ' "$work/release.json")"
  gh release download "$RELEASE_TAG" --repo "$GITHUB_REPOSITORY" --pattern "$asset" --dir "$work"
  printf '%s  %s\n' "${checksum#sha256:}" "$receipt" | sha256sum --check --status
  image="$(jq -er .image "$receipt")"
  digest="${image##*@}"
  built=false
else
  printf '%s' "$GH_TOKEN" | docker login ghcr.io --username "$GITHUB_ACTOR" --password-stdin
  docker buildx create --driver docker-container --use
  docker buildx build --platform linux/amd64 --file "$recipe" "${build_args[@]}" \
    --label "org.opencontainers.image.source=https://github.com/$GITHUB_REPOSITORY" \
    --label "org.opencontainers.image.revision=$GITHUB_SHA" \
    --label "org.opencontainers.image.version=$image_version" \
    --label "io.dev-agent.substrate.component=$COMPONENT" "${base_labels[@]}" \
    --attest type=provenance,mode=min,version=v0.2 \
    --metadata-file "$work/build.json" --tag "$repository:build-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" --push .
  digest="$(jq -er '."containerimage.digest"' "$work/build.json")"
  image="$repository@$digest"
  jq -n --arg component "$COMPONENT" --arg repository "$GITHUB_REPOSITORY" --arg releaseTag "$RELEASE_TAG" \
    --arg releaseCommit "$release_commit" --arg recipeCommit "$GITHUB_SHA" --arg imageVersion "$image_version" --arg image "$image" \
    --arg baseImage "$base_image" --arg baseRecipeCommit "$base_recipe" '
    { version: 1, platform: "linux/amd64", component: $component, repository: $repository,
      releaseTag: $releaseTag, releaseCommit: $releaseCommit, recipeCommit: $recipeCommit,
      imageVersion: $imageVersion, image: $image }
    + if $baseImage == "" then {} else { baseImage: $baseImage, baseRecipeCommit: $baseRecipeCommit } end
  ' > "$receipt"
  built=true
fi
[[ "$image" == "$repository@$digest" && "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]
{
  printf 'built=%s\nrepository=%s\ndigest=%s\nimage=%s\n' "$built" "$repository" "$digest" "$image"
  printf 'receipt=%s\nrelease-commit=%s\nimage-version=%s\n' "$receipt" "$release_commit" "$image_version"
} >> "$GITHUB_OUTPUT"
