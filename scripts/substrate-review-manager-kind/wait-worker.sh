#!/usr/bin/env bash
set -euo pipefail

[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]
[[ "$(kubectl config current-context)" == kind-ci-agent-smoke ]]
[[ "$1" == ci-agent-proof-a || "$1" == ci-agent-proof-b ]]
for (( attempt=1; attempt<=90; attempt++ )); do
  workers="$("$SMOKE_ATE" --token-file "$SMOKE_TOKEN" get workers)"
  if grep -qE "$1[[:space:]]+WORKER_STATE_ACTIVE" <<< "$workers"; then
    exit 0
  fi
  sleep 2
done
printf '%s\n' "$workers"
exit 1
