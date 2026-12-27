#!/usr/bin/env bash
# Use the verified release and the effective deployment settings. Never emit Compose secrets.
set -euo pipefail
manifest=${1:?Expected the verified manifest}
settings=${2:?Expected the resolved image settings}
export INSPECT_RELEASE_ONLY=false
if [[ ${4:-} == --inspect-only ]]; then INSPECT_RELEASE_ONLY=true; fi
plan=$(mktemp)
trap 'rm -f -- "$plan"' EXIT

jq -e --slurpfile release "$manifest" '
  def valid_agy_session:
    (.substrateGeminiSession.image | split("@") | last) as $session |
    (.operations | type == "array" and index("review") != null) and
    all((.image, .substrateGeminiImage); (split("@") | last) != $session);
  . as $env |
  ($env.CODING_AGENT_ADDONS // "" | if . == "" then [] else try fromjson catch error("Invalid coding agent list") end) as $addons |
  if ($addons | type) != "array" or ($addons | map(.id) | unique | length) != ($addons | length)
      or any($addons[]; (.id | type != "string" or (test("^addon-[a-z][a-z0-9-]{0,30}\\z") | not))
        or (if .id == "addon-agy" then has("substrateAnthropicImage") else has("substrateGeminiImage") or has("substrateGeminiSession") end)
        or (has("substrateGeminiSession") and (valid_agy_session | not)))
  then error("Invalid coding agent ID or Substrate role") else
    [($release[0].images | del(.["ci-tools"]) | to_entries[]),
     (["CODEX_RUNNER_IMAGE", "CLAUDE_RUNNER_IMAGE", "OPENCODE_RUNNER_IMAGE"][] as $key |
       select(($env[$key] // "") != "") | {key: $key, value: $env[$key]}),
     ($addons | to_entries[] |
       {key: "docker-\(.key)", value: .value.image},
       (["substrateAnthropicImage", "substrateGeminiImage"][] as $key |
        select(.value | has($key)) | {key: "substrate-\(.key)", addon:.value.id, role:$key, value:.value[$key]}),
       (select(.value | has("substrateGeminiSession")) |
        {key: "substrate-\(.key)-session", addon:.value.id, role:"substrateGeminiSession", value:.value.substrateGeminiSession.image}))]
  end |
  if all(.[]; .value | type == "string" and test("^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}\\z"))
  then {docker: map(select(.key | startswith("substrate-") | not)) | unique_by(.value),
     substrate: map(select(.key | startswith("substrate-")) | {addon,role,image:.value} +
       (if .role == "substrateGeminiSession" then
         {labels:{"io.dev-agent.agy-session":"v1","io.dev-agent.agy-cli.version":"1.6.4"}} else {} end)) | sort}
  else error("All release and add-on images must be pinned by digest") end
' "$settings" > "$plan" 2>/dev/null || {
  echo "Invalid release or add-on settings. Check the roles and pinned image digests." >&2
  exit 1
}

# Workers can prewarm at the same time. Only pull immutable, missing Docker references here.
jq -r '.docker[] | [.key, .value] | @tsv' "$plan" | xargs -r -n 2 -P 4 bash -euc '
  start=$(date +%s%3N)
  image_platform() { docker image inspect --format "{{.Os}}/{{.Architecture}}" "$1" 2>/dev/null; }
  if [[ $(image_platform "$2") != linux/amd64 ]]; then
    if [[ $INSPECT_RELEASE_ONLY == true ]]; then
      printf "MISSING [release operator] Prepare %s %s for linux/amd64.\n" "$1" "${2##*@}" >&2
      exit 1
    fi
    docker pull --quiet --platform linux/amd64 -- "$2" >/dev/null
    [[ $(image_platform "$2") == linux/amd64 ]]
  fi
  printf "Prepared %s %s in %d ms\n" "$1" "${2##*@}" "$(( $(date +%s%3N) - start ))"
' pull-release

# A legacy digest-only receipt is unambiguous only for a single role.
if jq -e '.substrate | length > 0' "$plan" >/dev/null; then
  receipt=${3:-$plan.receipt}
  if [[ $# == 2 ]]; then trap 'rm -f -- "$plan" "$receipt"' EXIT; fi
  cp .substrate-prewarm.json "$receipt" 2>/dev/null &&
    jq -se --slurpfile release "$manifest" --slurpfile plan "$plan" '
      $plan[0].substrate as $roles |
      length == 1 and (.[0] | .tag == $release[0].tag and .commit == $release[0].commit and
        (.workers | type == "object" and length > 0 and all(.[];
          type == "array" and (sort == $roles or (($roles | length) == 1 and . == [$roles[0].image])))))
    ' "$receipt" >/dev/null 2>&1 || {
      echo "Require deploy/.substrate-prewarm.json for this release with every configured Substrate add-on role and digest on each worker." >&2
      exit 1
    }
fi
