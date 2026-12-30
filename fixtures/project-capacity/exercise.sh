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
  local status=0 backend
  for backend in docker substrate; do
    pnpm exec tsx fixtures/project-capacity/paired.mts "$backend" || status=1
  done
  return "$status"
}
with_fixture_cluster compare_backends
