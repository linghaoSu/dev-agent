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
printf '%s\n' fixture > "$work/marker"
printf '%s\n' 'FROM busybox:1.37.0' 'COPY marker /fixture-marker' > "$work/Dockerfile"
docker buildx build --builder "$builder" --platform linux/amd64 \
  --attest type=provenance,mode=min,version=v0.2 --metadata-file "$work/build.json" \
  --tag "$address/synthetic/addon:ci" --push "$work"
digest="$(jq -er '."containerimage.digest" | select(test("^sha256:[0-9a-f]{64}$"))' "$work/build.json")"
bash scripts/read-nightly-addon-provenance.sh "$address/synthetic/addon@$digest" > "$work/provenance.json"
jq -e 'any(.materials[]; (.uri | contains("busybox")) and (.digest.sha256 | test("^[0-9a-f]{64}$")))' \
  "$work/provenance.json" >/dev/null
printf '%s\n' 'Verified Buildx SLSA v0.2 provenance for a digest-addressed synthetic image'
