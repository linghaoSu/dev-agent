#!/usr/bin/env bash
set -euo pipefail

tag=${1:?Specify a release tag}
sha=${2:?Specify a recipe commit}
[[ "$sha" =~ ^[a-f0-9]{40}$ ]]
# Ignore the Session and Playwright receipts. The caller verifies the signed image.
gh release view "$tag" --repo linghaoSu/dev-agent --json assets |
  jq -er --arg sha "$sha" '
    [.assets[].name | capture("^substrate-codex-(?<version>[0-9]+[.][0-9]+[.][0-9]+)-" + $sha + "[.]json$").version]
    | if length == 1 then .[0] else error("Expected one Codex receipt for " + $sha) end'
