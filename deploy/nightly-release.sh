#!/usr/bin/env bash
# Select the published nightly for one Shanghai date. Only a successful, complete list can prove absence.
set -euo pipefail
tag=${1:?Expected a nightly tag}
[[ $tag =~ ^v0\.0\.0-nightly\.[0-9]{8}$ ]]
repo=linghaoSu/dev-agent
api=https://api.github.com/repos/$repo
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

get() {
  local status
  status=$(curl -qsS --max-time 30 --max-filesize 16777216 -o "$work/result" -w '%{http_code}' "$api/$1")
  case "$status" in
    200) ;;
    401|403) echo "GitHub release access denied or rate limited (HTTP $status)." >&2; exit 1 ;;
    404) echo "GitHub release status unknown (HTTP 404). Check repository visibility and the API route." >&2; exit 1 ;;
    *) echo "GitHub release lookup failed (HTTP $status)." >&2; exit 1 ;;
  esac
}

for ((page=1; ; page++)); do
  get "releases?per_page=100&page=$page"
  jq -es --arg api "$api" '
    length == 1 and (.[0] | type == "array" and length <= 100 and
      all(.[]; .url == ($api + "/releases/" + (.id|tostring)) and (.tag_name | type == "string")))
  ' "$work/result" >/dev/null || { echo "Invalid release list." >&2; exit 1; }
  if jq -e --arg tag "$tag" 'any(.[]; .tag_name == $tag)' "$work/result" >/dev/null; then break; fi
  if [[ $(jq length "$work/result") != 100 ]]; then
    echo "No published $tag in the public release list." >&2
    exit 0
  fi
done

digest=$(jq -er --arg tag "$tag" '
  map(select(.tag_name == $tag)) | select(length == 1) | .[0] |
  select(.draft == false and .prerelease == true and .published_at != null) |
  .assets | map(select(.name == "deployment-manifest.json")) | select(length == 1) |
  .[0] | select(.state == "uploaded") | .digest | select(test("^sha256:[0-9a-f]{64}$"))
' "$work/result") || { echo "Nightly release or manifest is incomplete." >&2; exit 1; }
get "commits/$tag"
commit=$(jq -ers 'select(length == 1) | .[0].sha | select(test("^[0-9a-f]{40}$"))' "$work/result")
printf '%s %s\n' "$commit" "$digest"
