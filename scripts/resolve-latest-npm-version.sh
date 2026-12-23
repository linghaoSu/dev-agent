#!/usr/bin/env bash
set -euo pipefail

pkg=${1:?Specify an npm package name}
registry=${2:-https://registry.npmjs.org}
version="$(curl -fsSL --retry 3 --retry-delay 2 --max-time 20 "${registry%/}/${pkg}/latest" | jq -er '.version')"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z]+)*$ ]]; then
  printf 'Invalid latest version resolved for %s: %s\n' "$pkg" "$version" >&2
  exit 1
fi
printf '%s\n' "$version"
