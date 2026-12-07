#!/usr/bin/env bash
# Verify in an isolated operator CI job with read access to the approved images.
set -euo pipefail
umask 077

usage() {
  printf '%s\n' 'Usage: verify-nightly-claude-addon.sh MANIFEST MANIFEST_SHA256 RELEASE_TAG RELEASE_COMMIT docker|ax APPROVED_IMAGE APPROVED_RECIPE_COMMIT RECEIPT' >&2
  exit 2
}
[[ $# == 8 ]] || usage
manifest=$1
manifest_digest=$2
tag=$3
commit=$4
backend=$5
image=$6
recipe=$7
receipt=$8
upstream=linghaoSu/dev-agent
hex_digest='^sha256:[0-9a-f]{64}$'
immutable_ref='^[a-z0-9][a-z0-9.:-]*/[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$'
[[ "$tag" =~ ^v0\.0\.0-nightly\.[0-9]{8}$ || "$tag" == "v0.0.0-dev.$commit" ]] || usage
[[ "$manifest_digest" =~ $hex_digest &&
   "$commit" =~ ^[0-9a-f]{40}$ && "$recipe" =~ ^[0-9a-f]{40}$ && "$image" =~ $immutable_ref ]] || usage
case "$backend" in docker|ax) ;; *) usage ;; esac

temp="$(mktemp -d)"
trap 'rm -rf -- "$temp"' EXIT
# Verify the bytes used below, and evaluate the untrusted receipt only once.
cp -- "$manifest" "$temp/manifest.json"
cp -- "$receipt" "$temp/receipt.json"
actual="$(sha256sum < "$temp/manifest.json")"
[[ "sha256:${actual%% *}" == "$manifest_digest" ]] || exit 1
core="$(jq -ers --arg repository "$upstream" --arg tag "$tag" --arg commit "$commit" '
  select(length == 1) | .[0]
  | select(.version == 1 and .repository == $repository and .tag == $tag and .commit == $commit)
  | .images.runner | select(type == "string")
' "$temp/manifest.json")"
base=$core
if [[ "$backend" == ax ]]; then
  base="$(jq -er '.axRunner | select(type == "string")' "$temp/manifest.json")"
fi
[[ "$core" =~ $immutable_ref && "$base" =~ $immutable_ref && "$image" != "$base" ]] || exit 1

jq -es --arg tag "$tag" --arg commit "$commit" --arg checksum "$manifest_digest" \
  --arg backend "$backend" --arg image "$image" --arg recipe "$recipe" --arg base "$base" '
  length == 1 and (.[0] |
    .version == 1 and .tag == $tag and .commit == $commit and .manifestDigest == $checksum
    and .backend == $backend and .image == $image and .recipeCommit == $recipe and .base == $base
    and (.claudeVersion | type == "string" and test("^[0-9]+[.][0-9]+[.][0-9]+$"))
    and (.provenance | type == "object"))
' "$temp/receipt.json" >/dev/null

source "$(dirname "${BASH_SOURCE[0]}")/nightly-addon-image-checks.sh"
inspect_nightly_addon_base "$base" "$temp" "$commit" "https://github.com/$upstream" "$backend" "$core" >&2
version="$(inspect_nightly_addon_image "$base" "$image" "$temp" "$recipe")"
jq -e --arg version "$version" --slurpfile provenance "$temp/provenance.json" '
  .claudeVersion == $version and .provenance == $provenance[0]
' "$temp/receipt.json" >/dev/null
printf '%s\n' "$image"
