#!/usr/bin/env bash
# Run on an authorized operator's isolated CI runner with a registry login.
set -euo pipefail
umask 077

usage() {
  printf 'Usage: %s NIGHTLY_TAG docker|ax DESTINATION_REPOSITORY RECEIPT_FILE\n' "$0" >&2
  exit 2
}
[[ $# == 4 ]] || usage
tag=$1
backend=$2
destination=$3
receipt="$(realpath -m -- "$4")"
upstream=linghaoSu/dev-agent
registry=ghcr.io/linghaosu/dev-agent
[[ "$tag" =~ ^v0\.0\.0-nightly\.[0-9]{8}$ ]] || usage
[[ "$destination" == */* && "$destination" != *@* && "${destination##*/}" != *:* &&
   "${destination,,}" != "$registry"* && ! -e "$receipt" ]] || usage
case "$backend" in
  docker) component=runner ;;
  ax) component=ax-runner ;;
  *) usage ;;
esac

cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
recipe="$(git rev-parse HEAD)"
recipe_files=(
  scripts/build-nightly-claude-addon.sh scripts/read-nightly-addon-provenance.sh
  docker/runner-agent-addons.Dockerfile docker/agent-addons/package.json docker/agent-addons/package-lock.json
)
if ! git diff --quiet HEAD -- "${recipe_files[@]}"; then
  printf 'The add-on build and verification recipe must match the checked-out commit.\n' >&2
  exit 1
fi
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
gh release download "$tag" --repo "$upstream" --pattern deployment-manifest.json --dir "$temp"
printf '%s  %s\n' "${asset_digest#sha256:}" "$temp/deployment-manifest.json" | sha256sum --check --status
base="$(jq -er --arg upstream "$upstream" --arg tag "$tag" --arg commit "$commit" --arg backend "$backend" '
  select(.version == 1 and .repository == $upstream and .tag == $tag and .commit == $commit)
  | if $backend == "docker" then .images.runner else .axRunner end
' "$temp/deployment-manifest.json")"
[[ "$commit" =~ ^[a-f0-9]{40}$ && "$base" == "$registry-$component@"* &&
   "${base#*@}" =~ ^sha256:[a-f0-9]{64}$ ]] || exit 1

docker pull --platform linux/amd64 "$base"
docker image inspect "$base" > "$temp/base.json"
jq -e --arg commit "$commit" --arg source "https://github.com/$upstream" '
  .[0] | .Os == "linux" and .Architecture == "amd64"
  and .Config.Labels["org.opencontainers.image.revision"] == $commit
  and .Config.Labels["org.opencontainers.image.source"] == $source
' "$temp/base.json" >/dev/null
if [[ "$backend" == ax ]]; then
  core="$(jq -er '.images.runner' "$temp/deployment-manifest.json")"
  target_core="$(jq -er '.[0].Config.Labels["io.dev-agent.core-runner"]' "$temp/base.json")"
  [[ "$core" == "$target_core" ]]
fi

docker buildx build --platform linux/amd64 --target claude --attest type=provenance,mode=min,version=v0.2 \
  --build-arg "PUBLIC_RUNNER_IMAGE=$base" \
  --label "org.opencontainers.image.base.name=${base%@*}" \
  --label "org.opencontainers.image.base.digest=${base#*@}" \
  --metadata-file "$temp/build.json" --file docker/runner-agent-addons.Dockerfile \
  --tag "$destination:$tag-$backend" --push .

digest="$(jq -er '."containerimage.digest" | select(test("^sha256:[a-f0-9]{64}$"))' "$temp/build.json")"
image="$destination@$digest"
docker pull --platform linux/amd64 "$image"
docker image inspect "$image" > "$temp/derived.json"
jq -e --slurpfile old "$temp/base.json" --arg baseName "${base%@*}" --arg baseDigest "${base#*@}" '
  .[0] as $new | $old[0][0] as $base
  | ($base.RootFS.Layers | length) as $layers
  | $layers > 0 and ($new.RootFS.Layers[:$layers] == $base.RootFS.Layers)
  and ($new.RootFS.Layers | length) > $layers
  and $new.Os == $base.Os and $new.Architecture == $base.Architecture
  and $new.Config.Entrypoint == $base.Config.Entrypoint
  and $new.Config.Cmd == $base.Config.Cmd
  and $new.Config.User == $base.Config.User
  and $new.Config.WorkingDir == $base.Config.WorkingDir
  and $new.Config.Labels["org.opencontainers.image.source"] == $base.Config.Labels["org.opencontainers.image.source"]
  and $new.Config.Labels["org.opencontainers.image.revision"] == $base.Config.Labels["org.opencontainers.image.revision"]
  and $new.Config.Labels["io.dev-agent.core-runner"] == $base.Config.Labels["io.dev-agent.core-runner"]
  and $new.Config.Labels["org.opencontainers.image.base.name"] == $baseName
  and $new.Config.Labels["org.opencontainers.image.base.digest"] == $baseDigest
' "$temp/derived.json" >/dev/null
bash scripts/read-nightly-addon-provenance.sh "$image" > "$temp/provenance.json"

version="$(jq -er '.[0].Config.Labels["io.dev-agent.claude-cli.version"] | select(test("^[0-9]+[.][0-9]+[.][0-9]+$"))' "$temp/derived.json")"
reported="$(docker run --rm --network none --entrypoint /usr/local/bin/claude "$image" --version)"
[[ "$reported" == "$version" || "$reported" == "$version "* ]]
jq -n --arg tag "$tag" --arg commit "$commit" --arg manifestDigest "$asset_digest" \
  --arg recipeCommit "$recipe" --arg backend "$backend" --arg base "$base" --arg image "$image" \
  --arg claudeVersion "$version" --slurpfile provenance "$temp/provenance.json" \
  '{version:1,tag:$tag,commit:$commit,manifestDigest:$manifestDigest,recipeCommit:$recipeCommit,
    backend:$backend,base:$base,image:$image,claudeVersion:$claudeVersion,provenance:$provenance[0]}' > "$receipt"
