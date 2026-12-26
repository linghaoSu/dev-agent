#!/usr/bin/env bash
# Use the verified release and the effective deployment settings. Never emit Compose secrets.
set -euo pipefail
manifest=${1:?Expected the verified manifest}
settings=${2:?Expected the resolved image settings}
plan=$(mktemp)
trap 'rm -f -- "$plan"' EXIT

jq -e --slurpfile release "$manifest" '
  . as $env |
  ($env.CODING_AGENT_ADDONS // "" | if . == "" then [] else fromjson end) as $addons |
  if ($addons | type) != "array" then error("Invalid coding agent list") else
    [($release[0].images | del(.["ci-tools"]) | to_entries[]),
     (["CODEX_RUNNER_IMAGE", "CLAUDE_RUNNER_IMAGE", "OPENCODE_RUNNER_IMAGE"][] as $key |
       select(($env[$key] // "") != "") | {key: $key, value: $env[$key]}),
     ($addons | to_entries[] |
       {key: "docker-\(.key)", value: .value.image},
       (["substrateAnthropicImage", "substrateGeminiImage"][] as $key |
        select(.value | has($key)) | {key: "substrate-\(.key)", value: .value[$key]}))]
  end |
  if all(.[]; .value | type == "string" and test("^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}\\z"))
  then {docker: map(select(.key | startswith("substrate-") | not)) | unique_by(.value),
     substrate: map(select(.key | startswith("substrate-")) | .value) | unique}
  else error("All release and add-on images must be pinned by digest") end
' "$settings" > "$plan"

# Cluster registries may only resolve on workers. The operator supplies a trusted per-worker receipt.
if jq -e '.substrate | length > 0' "$plan" >/dev/null; then
  jq -se --slurpfile release "$manifest" --slurpfile plan "$plan" '
    length == 1 and (.[0] | .tag == $release[0].tag and .commit == $release[0].commit and
      (.workers | type == "object" and length > 0 and all(.[]; sort == $plan[0].substrate)))
  ' .substrate-prewarm.json >/dev/null || {
    echo "Require deploy/.substrate-prewarm.json from the cluster for this release and every configured Substrate add-on digest." >&2
    exit 1
  }
fi

jq -r '.docker[] | [.key, .value] | @tsv' "$plan" | xargs -r -n 2 -P 4 bash -euc '
  start=$(date +%s%3N)
  docker pull --quiet --platform linux/amd64 -- "$2" >/dev/null
  [[ $(docker image inspect --format "{{.Os}}/{{.Architecture}}" "$2") == linux/amd64 ]]
  printf "Prepared %s %s in %d ms\n" "$1" "${2##*@}" "$(( $(date +%s%3N) - start ))"
' pull-release
