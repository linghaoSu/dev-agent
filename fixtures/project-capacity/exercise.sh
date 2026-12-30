#!/usr/bin/env bash
# The test databases and loopback registry are private to this hosted job.
set -euo pipefail
[[ "$RUNNER_ENVIRONMENT" == github-hosted ]]
source fixtures/substrate-project-tools/cluster.sh
trap 'docker ps -aq --filter "label=capacity-run=$GITHUB_RUN_ID" | xargs -r docker rm -f' EXIT

# Both backends pull the same guest, including its test workload.
docker build --network none --platform linux/amd64 --provenance=false -t capacity:check -f - fixtures/project-capacity <<'GUEST'
FROM docker.io/library/node:26-bookworm-slim@sha256:6e51a111eda76beb77c2d4ff863d21727f0a4e11239afd06280c4a00b0b68c3a
COPY guest.mjs /guest.mjs
CMD ["/usr/local/bin/node", "/guest.mjs"]
GUEST
CAPACITY_IMAGE=$(publish_fixture_image capacity:check capacity)
export CAPACITY_IMAGE
docker pull --platform linux/amd64 "$CAPACITY_IMAGE"

compare_backends() {
  local status=0 native finished result=0
  pnpm exec tsx fixtures/project-capacity/paired.mts docker || status=1
  pnpm exec tsx fixtures/project-capacity/paired.mts substrate &
  native=$!
  # The shared Kind harness owns the original port-forward. If its selected
  # Pod disappears, reconnect once while /ready is still polling. Never
  # restart the Worker or replay an already submitted guest command.
  if kill -0 "$router" 2>/dev/null; then
    wait -n -p finished "$native" "$router" || result=$?
    if [[ "${finished:-}" == "$native" ]]; then
      if (( result != 0 )); then status=1; fi
      return "$status"
    fi
    if [[ "${finished:-}" != "$router" ]]; then
      wait "$native" || true
      return 1
    fi
  fi
  echo "::warning::Kind router forward exited. Reconnecting once for the active capacity run."
  tail -n 6 "$identity/router.log" >&2
  "${k[@]}" -n ate-system port-forward --address 127.0.0.1 svc/atenet-router 18443:443 >"$identity/router-retry.log" 2>&1 &
  router=$!
  wait "$native" || status=1
  if (( status != 0 )); then tail -n 6 "$identity/router-retry.log" >&2; fi
  kill "$router" 2>/dev/null || true
  wait "$router" 2>/dev/null || true
  router=""
  return "$status"
}
with_fixture_cluster compare_backends
