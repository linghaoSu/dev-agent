#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]

work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
tag=v0.0.0-dev.0000000000000000000000000000000000000001
release_commit=0000000000000000000000000000000000000001
recipe_commit=0000000000000000000000000000000000000002
version=0.174.0
prefix=ghcr.io/linghaosu/dev-agent-substrate-codex
image="$prefix@sha256:$(printf '%064d' 1)"
receipt="$work/image.json"
jq -n --arg tag "$tag" --arg release "$release_commit" --arg recipe "$recipe_commit" \
  --arg version "$version" --arg image "$image" '
  {version:1,component:"substrate-codex",repository:"linghaoSu/dev-agent", platform:"linux/amd64",
    releaseTag:$tag,releaseCommit:$release,recipeCommit:$recipe,codexVersion:$version,image:$image}
' > "$receipt"

verify() {
  bash scripts/verify-substrate-codex-image.sh --schema-only "$1" "$tag" "$release_commit" "$recipe_commit" "$version"
}
[[ "$(verify "$receipt")" == "$image" ]]
for mutation in '.image = "ghcr.io/linghaosu/dev-agent-substrate-codex:latest"' \
  '.image |= sub("linghaosu"; "alternate")' '.platform = "linux/arm64"' \
  '.recipeCommit = "0000000000000000000000000000000000000003"' '.codexVersion = "0.174.1"'; do
  jq "$mutation" "$receipt" > "$work/invalid.json"
  if verify "$work/invalid.json"; then
    echo "Verifier accepted an invalid synthetic receipt" >&2
    exit 1
  fi
done
cat "$receipt" "$receipt" > "$work/invalid.json"
if verify "$work/invalid.json"; then
  echo "Verifier accepted multiple synthetic receipts" >&2
  exit 1
fi
echo "Immutable Codex receipt cases passed"
