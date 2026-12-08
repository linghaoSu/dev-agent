#!/usr/bin/env bash
# Build the real optional package with independent caches against two published bases.
set -euo pipefail

work="$(mktemp -d)"
suffix="${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"
registry="claude-layer-registry-$suffix"
builder=
cleanup() {
  if [[ -n "$builder" ]]; then docker buildx rm "$builder" >/dev/null 2>&1 || true; fi
  docker rm -f "$registry" >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT

docker run --detach --rm --name "$registry" --publish 127.0.0.1::5000 registry:3 >/dev/null
address="$(docker port "$registry" 5000/tcp)"
[[ "$address" =~ ^127\.0\.0\.1:[0-9]+$ ]]
curl -fsS --retry 5 --retry-connrefused --max-time 2 "http://$address/v2/" >/dev/null
printf '[registry."%s"]\n  http = true\n' "$address" > "$work/buildkit.toml"

repository=claude/layer-proof
accept='application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json'
manifest() {
  curl -fsS --max-time 10 -H "Accept: $accept" "http://$address/v2/$repository/manifests/$1"
}

verify() {
  local tag=$1 backend=$2 base image index leaf binary_hash
  builder="claude-layer-$backend-$suffix"
  docker buildx create --name "$builder" --driver docker-container \
    --driver-opt network=host --buildkitd-config "$work/buildkit.toml" >/dev/null
  BUILDX_BUILDER="$builder" bash scripts/build-nightly-claude-addon.sh "$tag" "$backend" "$address/$repository" "$work/$backend.json"
  base="$(jq -er .base "$work/$backend.json")"
  image="$(jq -er .image "$work/$backend.json")"
  index="$(docker image inspect --format '{{len .RootFS.Layers}}' "$base")"
  leaf="$(manifest "${image##*@}" | jq -er '
    [.manifests[] | select(.platform.os == "linux" and .platform.architecture == "amd64") | .digest]
    | select(length == 1) | .[0] | select(test("^sha256:[a-f0-9]{64}$"))
  ')"
  manifest "$leaf" | jq -cer --argjson index "$index" '
    .layers[$index] | select(.size > 100000000 and (.digest | test("^sha256:[a-f0-9]{64}$")))
  ' > "$work/$backend.layer"
  docker image inspect "$image" | jq -er --argjson index "$index" '
    .[0].RootFS.Layers[$index] | select(test("^sha256:[a-f0-9]{64}$"))
  ' > "$work/$backend.diff-id"
  binary_hash="$(docker run --rm --network none --entrypoint sha256sum "$image" \
    /opt/dev-agent/claude-cli/node_modules/@anthropic-ai/claude-code/bin/claude.exe)"
  [[ "${binary_hash%% *}" == 5d3404165dbce2799e52375361a3704151c927cdb1c7d2b42ec7847aa21f26da ]]
  printf '%s %s preserved CLI %s and produced layer %s\n' \
    "$backend" "$tag" "${binary_hash%% *}" "$(jq -er .digest "$work/$backend.layer")"
  docker buildx rm "$builder" >/dev/null
  builder=
}

verify v0.0.0-dev.896278d16211b1c33f52f17fa0f25d3a8593ef03 docker
verify v0.0.0-dev.61aab54c0f253544701cb27e009dee0cb31117e4 ax
diff -u "$work/docker.diff-id" "$work/ax.diff-id"
diff -u "$work/docker.layer" "$work/ax.layer"
printf 'Claude add-ons preserved the original CLI and share layer %s (diff ID %s) across different Docker and AX release bases.\n' \
  "$(jq -er .digest "$work/ax.layer")" "$(cat "$work/ax.diff-id")"
