#!/usr/bin/env bash
# GitHub-hosted fixture: no operator credentials or vendor software.
set -euo pipefail

work="$(mktemp -d)"
suffix="${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"
builder="addon-provenance-$suffix"
registry="addon-registry-$suffix"
cleanup() {
  docker buildx rm "$builder" >/dev/null 2>&1 || true
  docker rm -f "$registry" >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT

docker run --detach --rm --name "$registry" --publish 127.0.0.1::5000 registry:3 >/dev/null
address="$(docker port "$registry" 5000/tcp)"
[[ "$address" =~ ^127\.0\.0\.1:[0-9]+$ ]]
for (( attempt=0; attempt<30; attempt++ )); do
  curl -fsS --max-time 2 "http://$address/v2/" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS --max-time 2 "http://$address/v2/" >/dev/null

printf '[registry."%s"]\n  http = true\n' "$address" > "$work/buildkit.toml"
docker buildx create --name "$builder" --driver docker-container \
  --driver-opt network=host --buildkitd-config "$work/buildkit.toml" >/dev/null
mkdir "$work/context"
tag=v0.0.0-nightly.20260101
commit=1111111111111111111111111111111111111111
recipe=2222222222222222222222222222222222222222
version=1.2.3
base_repo="$address/synthetic/base"
addon_repo="$address/synthetic/addon"
build() {
  local ref=$1 platform=$2
  shift 2
  docker buildx build --builder "$builder" --platform "$platform" --metadata-file "$work/build.json" \
    --tag "$ref:ci" --push "$@" "$work/context" >&2
  jq -er --arg ref "$ref" '"\($ref)@\(."containerimage.digest" | select(test("^sha256:[a-f0-9]{64}$")))"' "$work/build.json"
}

printf '%s\n' parent > "$work/context/marker"
printf '%s\n' 'FROM busybox:1.37.0' 'COPY marker /fixture-parent' > "$work/context/Dockerfile"
base="$(build "$base_repo" linux/amd64 --provenance=false \
  --label "org.opencontainers.image.revision=$commit" \
  --label 'org.opencontainers.image.source=https://github.com/linghaoSu/dev-agent')"
printf '%s\n' child > "$work/context/marker"
printf '%s\n' "FROM $base" 'COPY marker /fixture-child' > "$work/context/Dockerfile"
addon_labels=(
  --label "org.opencontainers.image.base.name=${base%@*}"
  --label "org.opencontainers.image.base.digest=${base#*@}"
  --label "io.dev-agent.claude-addon.recipe-revision=$recipe"
  --label "io.dev-agent.claude-cli.version=$version"
)
image="$(build "$addon_repo" linux/amd64 --attest type=provenance,mode=min,version=v0.2 "${addon_labels[@]}")"
core=$base
write_manifest() {
  jq -n --arg core "$core" --arg ax "$1" --arg tag "$tag" --arg commit "$commit" \
    '{version:1,repository:"linghaoSu/dev-agent",tag:$tag,commit:$commit,images:{runner:$core},axRunner:$ax}' > "$work/manifest.json"
  manifest_digest="$(sha256sum < "$work/manifest.json")"
  manifest_digest="sha256:${manifest_digest%% *}"
}
write_manifest "$base"
make_receipt() {
  local ref=$1 backend=${2:-docker}
  bash scripts/read-nightly-addon-provenance.sh "$ref" > "$work/provenance.json"
  jq -n --arg tag "$tag" --arg commit "$commit" --arg digest "$manifest_digest" --arg recipe "$recipe" \
    --arg base "$base" --arg image "$ref" --arg version "$version" --arg backend "$backend" --slurpfile provenance "$work/provenance.json" \
    '{version:1,tag:$tag,commit:$commit,manifestDigest:$digest,recipeCommit:$recipe,backend:$backend,
      base:$base,image:$image,claudeVersion:$version,provenance:$provenance[0]}' > "$work/receipt.json"
}
verify() {
  bash scripts/verify-nightly-claude-addon.sh "$work/manifest.json" "$manifest_digest" "$tag" "$commit" \
    "${3:-docker}" "$1" "$recipe" "$2"
}
reject() {
  local expectation=$1
  shift
  if verify "$@" > "$work/rejected.out" 2> "$work/rejected.err"; then
    printf 'Unexpectedly accepted %s\n' "$expectation" >&2
    exit 1
  fi
  [[ ! -s "$work/rejected.out" ]]
  printf '%s rejected\n' "$expectation"
}
make_receipt "$image"
[[ "$(verify "$image" "$work/receipt.json")" == "$image" ]]

for changed in '.commit = "wrong"' '.manifestDigest = "wrong"' '.base = "wrong"' '.recipeCommit = "wrong"' \
               '.backend = "ax"' '.claudeVersion = "9.9.9"' '.provenance.materials = []'; do
  jq "$changed" "$work/receipt.json" > "$work/wrong.json"
  reject "$changed" "$image" "$work/wrong.json"
done
reject 'unapproved digest' "$base" "$work/receipt.json"
jq '.backend = "ax"' "$work/receipt.json" > "$work/wrong.json"
reject 'AX base missing core runner linkage' "$image" "$work/wrong.json" ax

# Real registry objects can carry plausible labels and still have the wrong ancestry or platform.
printf '%s\n' 'FROM busybox:1.37.0' 'COPY marker /unrelated' > "$work/context/Dockerfile"
wrong="$(build "$address/synthetic/wrong-base" linux/amd64 --attest type=provenance,mode=min,version=v0.2 \
  "${addon_labels[@]}" --label "org.opencontainers.image.revision=$commit" \
  --label 'org.opencontainers.image.source=https://github.com/linghaoSu/dev-agent')"
make_receipt "$wrong"
reject 'registry image with unrelated layers' "$wrong" "$work/receipt.json"
wrong="$(build "$address/synthetic/wrong-platform" linux/arm64 --attest type=provenance,mode=min,version=v0.2 \
  "${addon_labels[@]}")"
make_receipt "$wrong"
reject 'arm64-only registry image' "$wrong" "$work/receipt.json"

printf '%s\n' "FROM $core" 'COPY marker /fixture-ax-base' > "$work/context/Dockerfile"
base="$(build "$address/synthetic/ax-base" linux/amd64 --provenance=false --label "io.dev-agent.core-runner=$core")"
write_manifest "$base"
printf '%s\n' "FROM $base" 'COPY marker /fixture-ax-addon' > "$work/context/Dockerfile"
image="$(build "$address/synthetic/ax-addon" linux/amd64 --attest type=provenance,mode=min,version=v0.2 \
  --label "org.opencontainers.image.base.name=${base%@*}" --label "org.opencontainers.image.base.digest=${base#*@}" \
  --label "io.dev-agent.claude-addon.recipe-revision=$recipe" --label "io.dev-agent.claude-cli.version=$version")"
make_receipt "$image" ax
[[ "$(verify "$image" "$work/receipt.json" ax)" == "$image" ]]

tag="v0.0.0-dev.$commit"
write_manifest "$base"
make_receipt "$image" ax
[[ "$(verify "$image" "$work/receipt.json" ax)" == "$image" ]]

tag=v0.0.0-dev.3333333333333333333333333333333333333333
write_manifest "$base"
make_receipt "$image" ax
reject 'Dev tag whose suffix differs from the matching manifest and receipt commit' "$image" "$work/receipt.json" ax
printf '%s\n' 'Verified approved Nightly and Dev add-ons against real synthetic registry images and Buildx SLSA v0.2 provenance'
