#!/usr/bin/env bash
# Run on an authorized operator's isolated CI runner with a registry login.
set -euo pipefail
umask 077

usage() {
  printf 'Usage: %s RELEASE_TAG docker|ax DESTINATION_REPOSITORY RECEIPT_FILE\n       %s --verify-only RELEASE_TAG docker|ax [cursor]\n' "$0" "$0" >&2
  exit 2
}
verify_only=false
target=claude
if [[ "${1:-}" == --verify-only ]]; then
  verify_only=true
  shift
  if [[ $# == 3 && $3 == cursor ]]; then
    target=full
  elif [[ $# != 2 ]]; then
    usage
  fi
else
  [[ $# == 4 ]] || usage
fi
tag=$1
backend=$2
upstream=linghaoSu/dev-agent
registry=ghcr.io/linghaosu/dev-agent
[[ "$tag" =~ ^v0\.0\.0-nightly\.[0-9]{8}$ || "$tag" =~ ^v0\.0\.0-dev\.[0-9a-f]{40}$ ]] || usage
if [[ "$verify_only" == false ]]; then
  destination=$3
  receipt="$(realpath -m -- "$4")"
  [[ "$destination" == */* && "$destination" != *@* && "${destination##*/}" != *:* &&
     "${destination,,}" != "$registry"* && ! -e "$receipt" ]] || usage
fi
case "$backend" in
  docker) component=runner ;;
  ax) component=ax-runner ;;
  *) usage ;;
esac

cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
recipe="$(git rev-parse HEAD)"
recipe_files=(
  scripts/build-nightly-claude-addon.sh scripts/read-nightly-addon-provenance.sh scripts/nightly-addon-image-checks.sh
  docker/runner-agent-addons.Dockerfile docker/agent-addons/package.json docker/agent-addons/package-lock.json
)
if ! git diff --quiet HEAD -- "${recipe_files[@]}"; then
  printf 'The add-on build and verification recipe must match the checked-out commit.\n' >&2
  exit 1
fi
source scripts/nightly-addon-image-checks.sh
temp="$(mktemp -d)"
trap 'rm -rf -- "$temp"' EXIT

gh api "repos/$upstream/releases/tags/$tag" > "$temp/release.json"
asset_digest="$(jq -er --arg tag "$tag" '
  select(.tag_name == $tag and .draft == false and .prerelease == true and .published_at != null)
  | [.assets[] | select(.name == "deployment-manifest.json")]
  | select(length == 1) | .[0] | select(.state == "uploaded")
  | .digest | select(test("^sha256:[a-f0-9]{64}$"))
' "$temp/release.json")"
commit="$(gh api "repos/$upstream/commits/$tag" --jq '.sha')"
[[ "$tag" != v0.0.0-dev.* || "$tag" == "v0.0.0-dev.$commit" ]] || exit 1
gh release download "$tag" --repo "$upstream" --pattern deployment-manifest.json --dir "$temp"
printf '%s  %s\n' "${asset_digest#sha256:}" "$temp/deployment-manifest.json" | sha256sum --check --status
base="$(jq -er --arg upstream "$upstream" --arg tag "$tag" --arg commit "$commit" --arg backend "$backend" '
  select(.version == 1 and .repository == $upstream and .tag == $tag and .commit == $commit)
  | if $backend == "docker" then .images.runner else .axRunner end
' "$temp/deployment-manifest.json")"
[[ "$commit" =~ ^[a-f0-9]{40}$ && "$base" == "$registry-$component@"* &&
   "${base#*@}" =~ ^sha256:[a-f0-9]{64}$ ]] || exit 1

core="$(jq -er '.images.runner' "$temp/deployment-manifest.json")"
inspect_nightly_addon_base "$base" "$temp" "$commit" "https://github.com/$upstream" "$backend" "$core"

verify_cli_version() {
  local image_ref=$1 version=$2 reported
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
  reported="$(docker run --rm --network none --entrypoint /usr/local/bin/claude "$image_ref" --version)"
  [[ "$reported" == "$version" || "$reported" == "$version "* ]]
}

build_args=(--platform linux/amd64 --target "$target"
  --build-arg "PUBLIC_RUNNER_IMAGE=$base"
  --label "io.dev-agent.claude-addon.recipe-revision=$recipe"
  --label "org.opencontainers.image.base.name=${base%@*}"
  --label "org.opencontainers.image.base.digest=${base#*@}"
  --file docker/runner-agent-addons.Dockerfile
)

if [[ "$verify_only" == true ]]; then
  local_image="dev-agent-$target-addon-smoke:$tag-$backend"
  docker buildx build "${build_args[@]}" --load --tag "$local_image" .
  version="$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.claude-cli.version" }}' "$local_image")"
  verify_cli_version "$local_image" "$version"
  printf 'Claude add-on smoke passed: backend=%s base=%s version=%s\n' "$backend" "$base" "$version"
  if [[ "$target" == full ]]; then
    cursor_version="$(docker image inspect --format '{{ index .Config.Labels "io.dev-agent.cursor-cli.version" }}' "$local_image")"
    entrypoint=()
    if [[ "$backend" == ax ]]; then entrypoint=(--entrypoint /usr/local/bin/ci-agent-runner-entrypoint); fi
    docker run --rm --network none "${entrypoint[@]}" \
      --env CI_AGENT_RUNNER_AGENT=cursor --env "CI_AGENT_CURSOR_SMOKE_VERSION=$cursor_version" \
      "$local_image" sh -ec '
        test -n "$CI_AGENT_CURSOR_SMOKE_VERSION"
        test "$(readlink -f "$(command -v agent)")" = "$(readlink -f "$(command -v cursor-agent)")"
        test "$(agent --disable-auto-update --version)" = "$CI_AGENT_CURSOR_SMOKE_VERSION"
        help="$(agent --disable-auto-update --help)"
        for option in --workspace --print --force --trust --sandbox --output-format stream-json; do
          printf "%s\n" "$help" | grep -Fq -- "$option"
        done
        git --version
        rg --version
      '
    printf 'Cursor add-on smoke passed: backend=%s base=%s version=%s\n' "$backend" "$base" "$cursor_version"
  fi
  exit 0
fi

docker buildx build "${build_args[@]}" --attest type=provenance,mode=min,version=v0.2 \
  --metadata-file "$temp/build.json" \
  --tag "$destination:$tag-$backend" --push .

digest="$(jq -er '."containerimage.digest" | select(test("^sha256:[a-f0-9]{64}$"))' "$temp/build.json")"
image="$destination@$digest"
version="$(inspect_nightly_addon_image "$base" "$image" "$temp" "$recipe")"
verify_cli_version "$image" "$version"
jq -n --arg tag "$tag" --arg commit "$commit" --arg manifestDigest "$asset_digest" \
  --arg recipeCommit "$recipe" --arg backend "$backend" --arg base "$base" --arg image "$image" \
  --arg claudeVersion "$version" --slurpfile provenance "$temp/provenance.json" \
  '{version:1,tag:$tag,commit:$commit,manifestDigest:$manifestDigest,recipeCommit:$recipeCommit,
    backend:$backend,base:$base,image:$image,claudeVersion:$claudeVersion,provenance:$provenance[0]}' > "$receipt"
