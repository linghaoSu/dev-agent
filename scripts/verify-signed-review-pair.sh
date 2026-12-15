#!/usr/bin/env bash
set -euo pipefail

sha=$RELEASE_COMMIT
[[ "$sha" =~ ^[a-f0-9]{40}$ ]]
tag=v0.0.0-dev.$sha
repo=linghaoSu/dev-agent
work=$(mktemp -d)
container=""
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null || true; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
gh api "repos/$repo/releases/tags/$tag" | jq -e --arg tag "$tag" \
  '.tag_name == $tag and .draft == false and .published_at != null' >/dev/null
test "$(gh api "repos/$repo/commits/$tag" --jq .sha)" = "$sha"
cli=$(sed -n 's/^ARG CODEX_CLI_VERSION=//p' docker/substrate-codex-runner.Dockerfile)
[[ "$cli" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]

# A receipt is not sufficient on its own. Check signer, platform, digest and
# revision before running anything. Never fall back to a locally built image.
verified() {
  local role=$1 version=$2 asset="substrate-$1-$2-$sha.json"
  shift 2
  gh release download "$tag" --repo "$repo" --pattern "$asset" --dir "$work"
  bash scripts/verify-substrate-addon-image.sh "$@" "$work/$asset" "$role" \
    "$tag" "$sha" "$sha" "$version" "$(jq -er .image "$work/$asset")"
}
manager=$(verified manager "$tag")
codex=$(verified codex "$cli" --private-question)
unset GH_TOKEN
container=$(docker create --network none --pull never "$manager")
docker cp "$container:/opt/review" "$work/review"
for mode in harvest notice ordinary; do
  echo "Checking $mode with $manager and $codex"
  docker run --rm --network none --pull never --entrypoint node \
    -v "$work/review:/opt/review:ro" \
    -v "$PWD/tests/substrate-project-environment.mjs:/tmp/environment.mjs:ro" \
    "$codex" /tmp/environment.mjs "$mode"
done
bash fixtures/docker-private-evidence/native-actor-proof.sh "$codex"
