#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
# The Docker workspace and the Actor use the same two synthetic commits.
(
  cd "$RUNNER_TEMP"
  git init -q -b main review
  cd review
  git config user.name Fixture
  git config user.email fixture@example.test
  export GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z
  echo base > fixture.txt
  git add fixture.txt
  git commit -qm base
  git checkout -qb feature
  echo head > fixture.txt
  git commit -qam head
  echo "PROOF_HEAD_SHA=$(git rev-parse feature)" >> "$GITHUB_ENV"
  echo "PROOF_BASE_SHA=$(git rev-parse main)" >> "$GITHUB_ENV"
  git bundle create "$GITHUB_WORKSPACE/fixtures/metering/review.bundle" main feature
)
docker build --platform linux/amd64 -t ci-agent-worker-meter:check -f - . <<'DOCKERFILE'
FROM node:26-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
COPY fixtures/metering/review.bundle docker/substrate-review/actor-io.mjs docker/substrate-review/manager-result.mjs /fixture/
COPY --chmod=0755 fixtures/metering/worker-client.mjs /fixture/
DOCKERFILE
echo "PROOF_IMAGE=$(docker image inspect --format '{{.Id}}' ci-agent-worker-meter:check)" >> "$GITHUB_ENV"
